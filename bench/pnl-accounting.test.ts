import { describe, it, expect, afterAll, vi } from "vitest";
type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Database } from "bun:sqlite";
import { USDC_MINT } from "../engine/constants.js";
import { createDatabase } from "../engine/db.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import {
  DbService,
  type AdapterApi,
  type StrategyApi,
  type RevenueConfigApi,
  type EntryPrepApi,
} from "../engine/services.js";
import {
  executePaper,
  executeLive,
  computePaperFeeAccrualUsd,
  computePaperFeeAccrualDetailed,
} from "../engine/program.js";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import {
  applyCompoundToCostBasis,
  computeFeeAprPct,
  computeHodlValueUsd,
  computePositionAnalytics,
  computeRealizedPnlSol,
  computeRealizedPnlUsd,
  computeTimeInRangePct,
  paperClmmMarkUsd,
  solPriceOrNull,
} from "../engine/pnl.js";
import {
  TEST_ZERO_HARVEST_GATE,
  makeMemory,
  makePosition,
  type RecordedMemory,
} from "./helpers.js";
import { auditRow, deriveRealizedUsd } from "../engine/pnl-audit.js";
import { PositionCloseError } from "../engine/errors.js";
import { modelEntryOverhead } from "../engine/execution-reality.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Pure analytics ──────────────────────────────────────────────────────────

describe("computeHodlValueUsd", () => {
  it("values the entry legs at the current price (price up)", () => {
    // $500 X-leg + $500 Y-leg entered at price 100; price now 110.
    // X leg: 5 units × 110 = $550; Y leg unchanged $500 → $1050.
    expect(computeHodlValueUsd(500, 500, 100, 110)).toBeCloseTo(1050, 8);
  });

  it("values the entry legs at the current price (price down)", () => {
    expect(computeHodlValueUsd(500, 500, 100, 90)).toBeCloseTo(950, 8);
  });

  it("handles a zero Y leg (single-sided X entry)", () => {
    // $1000 all in the X leg at price 100; price now 110 → $1100.
    expect(computeHodlValueUsd(1000, 0, 100, 110)).toBeCloseTo(1100, 8);
  });

  it("handles a zero X leg (single-sided Y entry) as flat numeraire", () => {
    // $1000 all in the Y leg: no price exposure, benchmark stays $1000.
    expect(computeHodlValueUsd(0, 1000, 100, 110)).toBeCloseTo(1000, 8);
  });

  it("is flat when the price has not moved", () => {
    expect(computeHodlValueUsd(500, 500, 100, 100)).toBeCloseTo(1000, 8);
  });

  it("returns null for a non-positive entry price", () => {
    expect(computeHodlValueUsd(500, 500, 0, 110)).toBeNull();
    expect(computeHodlValueUsd(500, 500, -5, 110)).toBeNull();
  });
});

describe("computeFeeAprPct", () => {
  it("annualizes fees against cost basis by position age", () => {
    // $10 fees on $1000 basis over exactly 1 day → 1% daily → 365% APR.
    expect(computeFeeAprPct(10, 1000, DAY_MS)).toBeCloseTo(365, 6);
  });

  it("halves the APR when the same fees took twice as long", () => {
    expect(computeFeeAprPct(10, 1000, 2 * DAY_MS)).toBeCloseTo(182.5, 6);
  });

  it("returns null when age or basis is zero", () => {
    expect(computeFeeAprPct(10, 1000, 0)).toBeNull();
    expect(computeFeeAprPct(10, 0, DAY_MS)).toBeNull();
  });

  it("returns 0 when no fees were claimed", () => {
    expect(computeFeeAprPct(0, 1000, DAY_MS)).toBe(0);
  });
});

describe("computeTimeInRangePct", () => {
  const now = 1_700_000_000_000;

  it("is 100% when the position never went out of range", () => {
    expect(computeTimeInRangePct(10 * DAY_MS, null, now)).toBe(100);
  });

  it("discounts the current out-of-range stint", () => {
    // Age 10 days, OOR for the last 5 days → 50%.
    const oorSince = now - 5 * DAY_MS;
    expect(computeTimeInRangePct(10 * DAY_MS, oorSince, now)).toBeCloseTo(50, 6);
  });

  it("never goes below 0", () => {
    const oorSince = now - 20 * DAY_MS;
    expect(computeTimeInRangePct(10 * DAY_MS, oorSince, now)).toBe(0);
  });

  it("returns null when the age is zero", () => {
    expect(computeTimeInRangePct(0, null, now)).toBeNull();
  });
});

describe("computePositionAnalytics", () => {
  const now = 1_700_000_000_000;

  it("computes unrealized PnL including claimed fees", () => {
    const a = computePositionAnalytics(
      {
        depositedUsd: 1000,
        currentValueUsd: 1100,
        cumulativeFeesClaimedUsd: 25,
        entryPriceUsd: 100,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        openedAtMs: now - DAY_MS,
        outOfRangeSinceMs: null,
      },
      110,
      now,
    );
    expect(a.costBasisUsd).toBe(1000);
    expect(a.unrealizedPnlUsd).toBeCloseTo(125, 8);
    expect(a.unrealizedPnlPct).toBeCloseTo(12.5, 6);
    expect(a.feesClaimedUsd).toBe(25);
    expect(a.hodlValueUsd).toBeCloseTo(1050, 8);
    expect(a.ilVsHodlUsd).toBeCloseTo(50, 8);
    expect(a.timeInRangePct).toBe(100);
    expect(a.feeAprPct).toBeCloseTo((25 / 1000) * 365 * 100, 4);
    expect(a.ageMs).toBe(DAY_MS);
  });

  it("treats a zero entry leg as a valid single-sided position (not pre-migration)", () => {
    // Single-sided X entry: full $1000 in the X leg, Y leg 0. The HODL
    // benchmark must still be produced (0 is a real leg, NULL is not).
    const a = computePositionAnalytics(
      {
        depositedUsd: 1000,
        currentValueUsd: 1080,
        cumulativeFeesClaimedUsd: 0,
        entryPriceUsd: 100,
        entryAmountXUsd: 1000,
        entryAmountYUsd: 0,
        openedAtMs: now - DAY_MS,
        outOfRangeSinceMs: null,
      },
      110,
      now,
    );
    expect(a.hodlValueUsd).toBeCloseTo(1100, 8);
    expect(a.ilVsHodlUsd).toBeCloseTo(-20, 8);
    expect(a.unrealizedPnlUsd).toBeCloseTo(80, 8);
  });

  it("degrades gracefully for pre-migration rows (NULL entry fields)", () => {
    const a = computePositionAnalytics(
      {
        depositedUsd: 1000,
        currentValueUsd: 1200,
        cumulativeFeesClaimedUsd: 0,
        entryPriceUsd: null,
        entryAmountXUsd: null,
        entryAmountYUsd: null,
        openedAtMs: now - DAY_MS,
        outOfRangeSinceMs: null,
      },
      110,
      now,
    );
    // PnL falls back to the legacy deposited-vs-current model.
    expect(a.unrealizedPnlUsd).toBeCloseTo(200, 8);
    expect(a.hodlValueUsd).toBeNull();
    expect(a.ilVsHodlUsd).toBeNull();
  });

  it("degrades gracefully when no current price is available", () => {
    const a = computePositionAnalytics(
      {
        depositedUsd: 1000,
        currentValueUsd: 1100,
        cumulativeFeesClaimedUsd: 0,
        entryPriceUsd: 100,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        openedAtMs: now - DAY_MS,
        outOfRangeSinceMs: null,
      },
      null,
      now,
    );
    expect(a.hodlValueUsd).toBeNull();
    expect(a.ilVsHodlUsd).toBeNull();
  });
});

describe("computeRealizedPnlUsd", () => {
  it("is final value plus cumulative fees minus cost basis", () => {
    expect(computeRealizedPnlUsd(1100, 25, 1000)).toBeCloseTo(125, 8);
  });

  it("is negative when the position loses more than fees earned", () => {
    expect(computeRealizedPnlUsd(800, 25, 1000)).toBeCloseTo(-175, 8);
  });
});

describe("computeRealizedPnlSol (AX-R dual denomination)", () => {
  it("identity case: SOL price appreciation alone books USD profit but zero SOL PnL", () => {
    // Deposit 0.276 SOL @ $66.50, withdraw the same 0.276 SOL @ $70.30.
    const basisUsd = 0.276 * 66.5;
    const proceedsUsd = 0.276 * 70.3;
    expect(proceedsUsd - basisUsd).toBeGreaterThan(0); // USD realized > 0
    expect(
      computeRealizedPnlSol({
        proceedsUsd,
        basisUsd,
        entrySolPriceUsd: 66.5,
        exitSolPriceUsd: 70.3,
      }),
    ).toBeCloseTo(0, 10); // SOL realized == 0
  });

  it("credits fees net of close costs, each side at its own SOL price", () => {
    // Basis $100 entered @ $100/SOL (1 SOL in); proceeds $103 (incl. $5 fees
    // − $2 costs) exited @ $50/SOL → 2.06 SOL − 1 SOL = +1.06 SOL.
    expect(
      computeRealizedPnlSol({
        proceedsUsd: 103,
        basisUsd: 100,
        entrySolPriceUsd: 100,
        exitSolPriceUsd: 50,
      }),
    ).toBeCloseTo(1.06, 10);
  });

  it("returns null when any component is unavailable", () => {
    const base = { proceedsUsd: 100, basisUsd: 90, entrySolPriceUsd: 100, exitSolPriceUsd: 100 };
    expect(computeRealizedPnlSol({ ...base, proceedsUsd: null })).toBeNull();
    expect(computeRealizedPnlSol({ ...base, entrySolPriceUsd: null })).toBeNull();
    expect(computeRealizedPnlSol({ ...base, entrySolPriceUsd: undefined })).toBeNull();
    expect(computeRealizedPnlSol({ ...base, entrySolPriceUsd: 0 })).toBeNull();
    expect(computeRealizedPnlSol({ ...base, exitSolPriceUsd: -5 })).toBeNull();
    expect(computeRealizedPnlSol({ ...base, exitSolPriceUsd: Number.NaN })).toBeNull();
    expect(computeRealizedPnlSol({ ...base, basisUsd: Number.POSITIVE_INFINITY })).toBeNull();
  });

  it("solPriceOrNull accepts only finite positive prices", () => {
    expect(solPriceOrNull(66.5)).toBe(66.5);
    expect(solPriceOrNull(0)).toBeNull();
    expect(solPriceOrNull(-1)).toBeNull();
    expect(solPriceOrNull(null)).toBeNull();
    expect(solPriceOrNull(undefined)).toBeNull();
    expect(solPriceOrNull(Number.NaN)).toBeNull();
  });
});

describe("applyCompoundToCostBasis", () => {
  it("keeps total PnL continuous across a compound", () => {
    const before = { depositedUsd: 1000, currentValueUsd: 1100, highestValueUsd: 1150 };
    const feesAlreadyClaimed = 25;
    const pnlBefore = before.currentValueUsd + feesAlreadyClaimed - before.depositedUsd;

    const after = applyCompoundToCostBasis({ ...before, compoundedFeesUsd: 25 });
    const pnlAfter = after.currentValueUsd + feesAlreadyClaimed - after.depositedUsd;

    expect(pnlAfter).toBeCloseTo(pnlBefore, 8);
    expect(after.depositedUsd).toBeCloseTo(1025, 8);
    expect(after.currentValueUsd).toBeCloseTo(1125, 8);
  });

  it("raises highestValueUsd when the compounded value exceeds it", () => {
    const after = applyCompoundToCostBasis({
      depositedUsd: 1000,
      currentValueUsd: 1140,
      highestValueUsd: 1150,
      compoundedFeesUsd: 25,
    });
    expect(after.highestValueUsd).toBeCloseTo(1165, 8);
  });

  it("keeps highestValueUsd when the compounded value stays below it", () => {
    const after = applyCompoundToCostBasis({
      depositedUsd: 1000,
      currentValueUsd: 1000,
      highestValueUsd: 1200,
      compoundedFeesUsd: 25,
    });
    expect(after.highestValueUsd).toBeCloseTo(1200, 8);
  });

  it("seeds highestValueUsd from the new value when none was tracked", () => {
    const after = applyCompoundToCostBasis({
      depositedUsd: 1000,
      currentValueUsd: 1100,
      highestValueUsd: null,
      compoundedFeesUsd: 25,
    });
    expect(after.highestValueUsd).toBeCloseTo(1125, 8);
  });
});

// ─── Migration ───────────────────────────────────────────────────────────────

describe("migration v16 — pnl_accounting", () => {
  const tmpDirs: string[] = [];

  afterAll(() => {
    for (const dir of tmpDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds PnL columns and position_events to an old-schema DB, preserving rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-pnl-migration-"));
    tmpDirs.push(dir);
    const dbPath = join(dir, "old.db");

    // Build a pre-v16 database by hand: positions as of v15, _migrations 1..15 applied.
    const old = new Database(dbPath);
    old.exec(`
      CREATE TABLE positions (
        pool_address TEXT PRIMARY KEY,
        position_pubkey TEXT,
        deposited_usd REAL,
        current_value_usd REAL,
        token_x_symbol TEXT,
        token_y_symbol TEXT,
        active_bin_id INTEGER,
        lower_bin_id INTEGER,
        upper_bin_id INTEGER,
        timestamp INTEGER,
        out_of_range_since INTEGER,
        oor_cycle_count INTEGER DEFAULT 0,
        last_fee_claim_at INTEGER DEFAULT 0,
        last_rebalance_at INTEGER DEFAULT 0,
        trailing_stop_threshold REAL,
        highest_value_usd REAL,
        paper_exited_at INTEGER,
        entry_signal_timestamp INTEGER,
        entry_signal_snapshot_id INTEGER
      );
    `);
    old.exec(`
      CREATE TABLE _migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    for (let v = 1; v <= 15; v++) {
      old.run("INSERT INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)", [
        v,
        `legacy_v${v}`,
        Date.now(),
      ]);
    }
    old.run(
      `INSERT INTO positions (
        pool_address, position_pubkey, deposited_usd, current_value_usd,
        token_x_symbol, token_y_symbol, active_bin_id, lower_bin_id, upper_bin_id,
        timestamp, out_of_range_since, oor_cycle_count, last_fee_claim_at,
        last_rebalance_at, trailing_stop_threshold, highest_value_usd,
        paper_exited_at, entry_signal_timestamp, entry_signal_snapshot_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "LegacyPool111",
        null,
        1000,
        1200,
        "SOL",
        "USDC",
        5000,
        4980,
        5020,
        1700000000000,
        null,
        0,
        0,
        0,
        null,
        1200,
        null,
        null,
        null,
      ],
    );
    old.close();

    // Opening via createDatabase must run migration v16.
    const db = createDatabase(dbPath);
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const columns = (db.query("PRAGMA table_info(positions)").all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    for (const col of [
      "entry_price_usd",
      "entry_amount_x_usd",
      "entry_amount_y_usd",
      "cumulative_fees_claimed_usd",
      "closed_at",
      "realized_pnl_usd",
    ]) {
      expect(columns).toContain(col);
    }

    const eventsTable = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'position_events'")
      .get();
    expect(eventsTable).not.toBeNull();

    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const row = db
      .query("SELECT * FROM positions WHERE pool_address = ?")
      .get("LegacyPool111") as JsonRecord | null;
    expect(row).not.toBeNull();
    expect(Number(row!.deposited_usd)).toBe(1000);
    expect(Number(row!.current_value_usd)).toBe(1200);
    expect(Number(row!.cumulative_fees_claimed_usd)).toBe(0);
    expect(row!.entry_price_usd).toBeNull();
    expect(row!.entry_amount_x_usd).toBeNull();
    expect(row!.entry_amount_y_usd).toBeNull();
    expect(row!.closed_at).toBeNull();
    expect(row!.realized_pnl_usd).toBeNull();
    db.close();
  });

  it("migration v25 adds valuation anchor columns; legacy rows read NULL and round-trip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-anchor-migration-"));
    tmpDirs.push(dir);
    const dbPath = join(dir, "old.db");

    // Pre-v16 database (same hand-built shape as the v16 test): migrations
    // 16..25 replay naturally, including v25's anchor columns.
    const old = new Database(dbPath);
    old.exec(`
      CREATE TABLE positions (
        pool_address TEXT PRIMARY KEY,
        position_pubkey TEXT,
        deposited_usd REAL,
        current_value_usd REAL,
        token_x_symbol TEXT,
        token_y_symbol TEXT,
        active_bin_id INTEGER,
        lower_bin_id INTEGER,
        upper_bin_id INTEGER,
        timestamp INTEGER,
        out_of_range_since INTEGER,
        oor_cycle_count INTEGER DEFAULT 0,
        last_fee_claim_at INTEGER DEFAULT 0,
        last_rebalance_at INTEGER DEFAULT 0,
        trailing_stop_threshold REAL,
        highest_value_usd REAL,
        paper_exited_at INTEGER,
        entry_signal_timestamp INTEGER,
        entry_signal_snapshot_id INTEGER
      );
    `);
    old.exec(`
      CREATE TABLE _migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    for (let v = 1; v <= 15; v++) {
      old.run("INSERT INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)", [
        v,
        `legacy_v${v}`,
        Date.now(),
      ]);
    }
    old.run(
      `INSERT INTO positions (
        pool_address, position_pubkey, deposited_usd, current_value_usd,
        token_x_symbol, token_y_symbol, active_bin_id, lower_bin_id, upper_bin_id,
        timestamp, out_of_range_since, oor_cycle_count, last_fee_claim_at,
        last_rebalance_at, trailing_stop_threshold, highest_value_usd,
        paper_exited_at, entry_signal_timestamp, entry_signal_snapshot_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "LegacyPool111",
        null,
        1000,
        1000,
        "SOL",
        "USDC",
        5000,
        4980,
        5020,
        1700000000000,
        null,
        0,
        0,
        0,
        null,
        1000,
        null,
        null,
        null,
      ],
    );
    old.close();

    // Opening via createDatabase must run migrations 16..37.
    const db = createDatabase(dbPath);
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const columns = (db.query("PRAGMA table_info(positions)").all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    for (const col of [
      "valuation_anchor_price_usd",
      "valuation_anchor_bin_id",
      "valuation_anchor_value_usd",
      // #325: quote anchor column lands via migration v37 on this same
      // pre-v16 → current upgrade path.
      "valuation_anchor_quote_price_usd",
    ]) {
      expect(columns).toContain(col);
    }
    db.close();

    // Legacy row reads NULL anchors (entry-anchor fallback) and a stamped
    // savePosition round-trips the anchor (validates the 41 placeholders).
    // Note: v18 re-keys legacy paper rows to `paper-<pool>` synthetic ids.
    const layer = DbLive(dbPath);
    const result = await runDb(
      Effect.gen(function* () {
        const svc = yield* DbService;
        const legacy = yield* svc.getPosition("paper-LegacyPool111");
        yield* svc.savePosition({
          positionId: "paper-anchored",
          poolAddress: "pool1",
          positionPubKey: null,
          depositedUsd: 1000,
          currentValueUsd: 1000,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          activeBinId: 5000,
          lowerBinId: 4980,
          upperBinId: 5020,
          timestamp: Date.now(),
          outOfRangeSince: null,
          oorCycleCount: 0,
          lastFeeClaimAt: 0,
          trailingStopThreshold: null,
          highestValueUsd: null,
          lastRebalanceAt: 0,
          paperExitedAt: null,
          entrySignalTimestamp: null,
          entrySignalSnapshotId: null,
          entryPriceUsd: 100,
          entryAmountXUsd: 500,
          entryAmountYUsd: 500,
          cumulativeFeesClaimedUsd: 0,
          cumulativeRewardsClaimedUsd: 0,
          closedAt: null,
          realizedPnlUsd: null,
          valuationAnchorPriceUsd: 100,
          valuationAnchorBinId: 5000,
          valuationAnchorValueUsd: 1000,
          valuationAnchorQuotePriceUsd: 100,
        });
        return { legacy, reread: yield* svc.getPosition("paper-anchored") };
      }),
      layer,
    );
    expect(result.legacy).not.toBeNull();
    expect(result.legacy!.valuationAnchorPriceUsd).toBeNull();
    expect(result.legacy!.valuationAnchorBinId).toBeNull();
    expect(result.legacy!.valuationAnchorValueUsd).toBeNull();
    expect(result.legacy!.valuationAnchorQuotePriceUsd).toBeNull();
    expect(result.reread).not.toBeNull();
    expect(result.reread!.valuationAnchorPriceUsd).toBe(100);
    expect(result.reread!.valuationAnchorBinId).toBe(5000);
    expect(result.reread!.valuationAnchorValueUsd).toBe(1000);
    expect(result.reread!.valuationAnchorQuotePriceUsd).toBe(100);
  });

  it("anchor quote follows the anchor-price stamp: re-stamp with unknown quote clears the stale quote (#325)", async () => {
    const layer = DbLive(":memory:");
    const stamped = makePosition({ positionId: "paper-quote-pairing" });
    stamped.valuationAnchorPriceUsd = 100;
    stamped.valuationAnchorBinId = 5000;
    stamped.valuationAnchorValueUsd = 1000;
    stamped.valuationAnchorQuotePriceUsd = 100;
    const result = await runDb(
      Effect.gen(function* () {
        const svc = yield* DbService;
        yield* svc.savePosition(stamped);
        // Unstamped save (mark refresh shape): anchor + quote survive.
        const refreshed = yield* svc.getPosition("paper-quote-pairing");
        yield* svc.savePosition({ ...refreshed!, valuationAnchorPriceUsd: null });
        const kept = yield* svc.getPosition("paper-quote-pairing");
        // Rebalance re-stamp at a print where the quote price is unknown:
        // the stale $100 quote must NOT survive against the new anchor.
        yield* svc.savePosition({
          ...kept!,
          valuationAnchorPriceUsd: 110,
          valuationAnchorValueUsd: 900,
          valuationAnchorQuotePriceUsd: null,
        });
        return yield* svc.getPosition("paper-quote-pairing");
      }),
      layer,
    );
    expect(result).not.toBeNull();
    expect(result!.valuationAnchorPriceUsd).toBe(110);
    expect(result!.valuationAnchorQuotePriceUsd).toBeNull();
  });
});

// ─── DB record keeping ───────────────────────────────────────────────────────

async function runDb<T, E>(
  effect: Effect.Effect<T, E, DbService>,
  layer: Layer.Layer<DbService, never, never>,
): Promise<T> {
  return Effect.runPromise(Effect.provide(effect, layer));
}

describe("DbService — position events + soft close", () => {
  it("records and reads position_events in creation order", async () => {
    const layer = DbLive(":memory:");
    const events = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePosition({ poolAddress: "pool1" }));
        yield* db.savePositionEvent({
          id: "evt-1",
          poolAddress: "pool1",
          positionPubKey: null,
          positionId: "paper-pool1",
          event: "ENTER",
          valueUsd: 1000,
          feesUsd: null,
          price: 100,
          metadata: { lowerBinId: 4980, upperBinId: 5020 },
          createdAt: 1000,
        });
        yield* db.savePositionEvent({
          id: "evt-2",
          poolAddress: "pool1",
          positionPubKey: null,
          positionId: "paper-pool1",
          event: "CLAIM",
          valueUsd: null,
          feesUsd: 25,
          price: 100,
          createdAt: 2000,
        });
        return yield* db.getPositionEvents("pool1");
      }),
      layer,
    );
    expect(events).toHaveLength(2);
    expect(events[0]!.event).toBe("ENTER");
    expect(events[0]!.valueUsd).toBe(1000);
    expect(events[0]!.price).toBe(100);
    expect(events[0]!.metadata).toContain("lowerBinId");
    expect(events[1]!.event).toBe("CLAIM");
    expect(events[1]!.feesUsd).toBe(25);
  });

  it("closePosition soft-closes: excluded from active, present in closed, realized PnL stored", async () => {
    const layer = DbLive(":memory:");
    const result = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePosition({ poolAddress: "pool1", currentValueUsd: 1100 }));
        yield* db.closePosition("paper-pool1", 125);
        const active = yield* db.getAllPositions();
        const closed = yield* db.getClosedPositions();
        const raw = yield* db.getPosition("paper-pool1");
        return { active, closed, raw };
      }),
      layer,
    );
    expect(result.active).toHaveLength(0);
    expect(result.closed).toHaveLength(1);
    expect(result.closed[0]!.poolAddress).toBe("pool1");
    expect(result.closed[0]!.realizedPnlUsd).toBeCloseTo(125, 8);
    expect(result.closed[0]!.closedAt).not.toBeNull();
    expect(result.raw).not.toBeNull();
  });

  it("getLatestSnapshotPrice returns the newest snapshot price or null", async () => {
    const layer = DbLive(":memory:");
    const prices = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const missing = yield* db.getLatestSnapshotPrice("pool1");
        yield* db.saveSnapshot({
          poolAddress: "pool1",
          timestamp: 1000,
          activeBinId: 5000,
          tvlUsd: 100_000,
          volume24hUsd: 1000,
          fees24hUsd: 10,
          apr: 5,
          currentPrice: 100,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
        });
        yield* db.saveSnapshot({
          poolAddress: "pool1",
          timestamp: 2000,
          activeBinId: 5001,
          tvlUsd: 100_000,
          volume24hUsd: 1000,
          fees24hUsd: 10,
          apr: 5,
          currentPrice: 110,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5001 },
        });
        const latest = yield* db.getLatestSnapshotPrice("pool1");
        return { missing, latest };
      }),
      layer,
    );
    expect(prices.missing).toBeNull();
    expect(prices.latest).toBe(110);
  });
});

// ─── Lifecycle: ENTER → CLAIM → price move → EXIT (paper path) ───────────────

// Minimal strategy surface for paper entries: only recommendBinRange is used.
const paperStrategy: StrategyApi = {
  computeMetrics: () => {
    throw new Error("not used");
  },
  checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
  computeBinUtilization: () => 1,
  computeFeeIlRatio: () => 1,
  recommendBinRange: (activeBinId: number) => ({
    lowerBinId: activeBinId - 20,
    upperBinId: activeBinId + 20,
  }),
  passesPreFilter: () => true,
};

describe("paper lifecycle PnL accounting", () => {
  it("ENTER snapshots entry price/legs and writes an ENTER event", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const cashFlows: number[] = [];
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const result = yield* executePaper(
          {
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            runnerSwapCostPct: 0.005,
            feeCaptureHarvestCostUsd: 0.01,
            feeCaptureConversionCostPct: 0.05,
            harvestTxCostUsdEst: 0.001,

            db,
            trackedPositions,
            strategy: paperStrategy,
            entryStrategySpec: "spot",
            debitPaperCash: (sizeUsd) => cashFlows.push(-sizeUsd),
          },
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "test entry",
            positionSizeUsd: 1000,
          },
          pool,
        );
        const tracked = [...trackedPositions.values()][0]!;
        const pos = yield* db.getPosition(tracked.positionId);
        const events = yield* db.getPositionEvents("pool1");
        return { result, pos, events, cashFlows };
      }),
      layer,
    );

    expect(outcome.result.executed).toBe(true);
    // W3-FIDELITY: ENTER debits position size + non-refundable entry overhead
    // (swap 0.5% + tx + priority) + refundable rent lock (0.045 SOL @ $150).
    const entryReality = modelEntryOverhead({
      positionSizeUsd: 1000,
      swapCostPct: 0.005,
      txCostUsd: 0.001,
      priorityFeeUsd: 0.001,
      rentLockLamports: 45_000_000,
      solPriceUsd: 150,
    });
    expect(outcome.cashFlows).toEqual([
      -(1000 + entryReality.nonRefundableUsd + entryReality.rentLockUsd),
    ]);
    expect(outcome.events[0]!.metadata).toContain(
      `"entryOverheadUsd":${entryReality.nonRefundableUsd}`,
    );
    expect(outcome.events[0]!.metadata).toContain(`"rentLockUsd":${entryReality.rentLockUsd}`);
    expect(outcome.pos).not.toBeNull();
    expect(outcome.pos!.entryPriceUsd).toBe(100);
    expect(outcome.pos!.entryAmountXUsd).toBeCloseTo(500, 8);
    expect(outcome.pos!.entryAmountYUsd).toBeCloseTo(500, 8);
    // CLMM valuation anchor seeds from the entry print (price, bin, value).
    expect(outcome.pos!.valuationAnchorPriceUsd).toBe(100);
    expect(outcome.pos!.valuationAnchorBinId).toBe(5000);
    expect(outcome.pos!.valuationAnchorValueUsd).toBe(1000);
    expect(outcome.pos!.cumulativeFeesClaimedUsd).toBe(0);
    expect(outcome.pos!.closedAt).toBeNull();
    expect(outcome.pos!.realizedPnlUsd).toBeNull();
    expect(outcome.events.map((e) => e.event)).toEqual(["ENTER"]);
    expect(outcome.events[0]!.valueUsd).toBe(1000);
    expect(outcome.events[0]!.price).toBe(100);
  });

  it("ENTER in a SOL-quoted pool stamps the quote anchor; a SOL double reprices the DB mark (#325)", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
      tokenYPriceUsd: 100,
      currentPrice: 100,
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* executePaper(
          {
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            runnerSwapCostPct: 0.005,
            feeCaptureHarvestCostUsd: 0.01,
            feeCaptureConversionCostPct: 0.05,
            harvestTxCostUsdEst: 0.001,
            db,
            trackedPositions,
            strategy: paperStrategy,
            entryStrategySpec: "spot",
          },
          {
            action: "ENTER",
            poolAddress: "solQuotedPool",
            confidence: 0.8,
            reasoning: "test entry",
            positionSizeUsd: 1000,
          },
          pool,
        );
        const tracked = [...trackedPositions.values()][0]!;
        const entered = yield* db.getPosition(tracked.positionId);
        // Next cycle: pool price in quote terms unchanged, SOL doubled.
        // Mark from the PERSISTED row exactly as refreshPositionValue does.
        const mark = paperClmmMarkUsd({
          depositedUsd: entered!.depositedUsd,
          entryPriceUsd: entered!.entryPriceUsd,
          anchorBinId: entered!.activeBinId,
          currentPrice: pool.currentPrice,
          lowerBinId: entered!.lowerBinId,
          upperBinId: entered!.upperBinId,
          binStep: pool.binStep,
          entryAmountXUsd: entered!.entryAmountXUsd,
          entryAmountYUsd: entered!.entryAmountYUsd,
          valuationAnchorPriceUsd: entered!.valuationAnchorPriceUsd,
          valuationAnchorBinId: entered!.valuationAnchorBinId,
          valuationAnchorValueUsd: entered!.valuationAnchorValueUsd,
          valuationAnchorQuotePriceUsd: entered!.valuationAnchorQuotePriceUsd,
          currentQuotePriceUsd: 200,
        });
        yield* db.savePosition({ ...entered!, currentValueUsd: mark! });
        return { entered, mark, reread: yield* db.getPosition(tracked.positionId) };
      }),
      layer,
    );

    expect(outcome.entered!.valuationAnchorQuotePriceUsd).toBe(100);
    expect(outcome.mark).toBeCloseTo(2000, 6);
    expect(outcome.reread!.currentValueUsd).toBeCloseTo(2000, 6);
  });

  it("EXIT computes realized PnL (value + fees − basis), writes EXIT event, soft-closes", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const cashFlows: number[] = [];
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const paperDeps = {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
          db,
          trackedPositions,
          strategy: paperStrategy,
          entryStrategySpec: "spot" as const,
          debitPaperCash: (sizeUsd: number): void => {
            cashFlows.push(-sizeUsd);
          },
          creditPaperCash: (netCreditUsd: number): void => {
            cashFlows.push(netCreditUsd);
          },
        };
        yield* executePaper(
          paperDeps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "test entry",
            positionSizeUsd: 1000,
          },
          pool,
        );

        // CLAIM $25 of fees (mirrors the engine's claim accounting).
        const pos = [...trackedPositions.values()][0]!;
        pos.cumulativeFeesClaimedUsd += 25;
        yield* db.savePosition(pos);
        yield* db.savePositionEvent({
          id: "evt-claim",
          poolAddress: "pool1",
          positionPubKey: null,
          positionId: pos.positionId,
          event: "CLAIM",
          valueUsd: null,
          feesUsd: 25,
          price: 100,
          createdAt: Date.now(),
        });

        // Price moves 100 → 110; the per-cycle value tracker marks the position to $1100.
        pos.currentValueUsd = 1100;
        yield* db.savePosition(pos);

        const exitResult = yield* executePaper(
          paperDeps,
          { action: "EXIT", poolAddress: "pool1", confidence: 0.9, reasoning: "test exit" },
          { ...pool, currentPrice: 110 },
        );

        const closed = yield* db.getClosedPositions();
        const active = yield* db.getAllPositions();
        const events = yield* db.getPositionEvents("pool1");
        return { exitResult, closed, active, events, cashFlows };
      }),
      layer,
    );

    expect(outcome.exitResult.executed).toBe(true);
    const expectedEntry = modelEntryOverhead({
      positionSizeUsd: 1000,
      swapCostPct: 0.005,
      txCostUsd: 0.001,
      priorityFeeUsd: 0.001,
      rentLockLamports: 45_000_000,
      solPriceUsd: 150,
    });
    expect(outcome.cashFlows[0]).toBeCloseTo(
      -(1000 + expectedEntry.nonRefundableUsd + expectedEntry.rentLockUsd),
      8,
    );
    // W3-FIDELITY: exit returns marked principal + fees − exit costs
    // (SOL/USDC is major-only: no settlement shortfall/swap; FEE_DESTINATION
    // defaults to compound so conversion is 0) + exact rent-lock refund.
    expect(outcome.cashFlows[1]).toBeCloseTo(1100 + 25 - 0.001 + expectedEntry.rentLockUsd, 2);
    expect(outcome.active).toHaveLength(0);
    expect(outcome.closed).toHaveLength(1);

    const closed = outcome.closed[0]!;
    // Old behavior folded both swaps + unconditional 5% fee conversion into
    // close costs (113.748). New invariant: gross income 25 + ilAndLvr 100 −
    // slippage 5 − gas/rent 0.003 = 119.997 (entry overhead paid at enter,
    // conversion 0 under compound); decomposition recorded on EXIT metadata.
    expect(closed.realizedPnlUsd).toBeCloseTo(119.997, 2);
    expect(outcome.events[2]!.metadata).toContain('"pnlDecomposition"');
    expect(closed.closedAt).not.toBeNull();

    expect(outcome.events.map((e) => e.event)).toEqual(["ENTER", "CLAIM", "EXIT"]);
    const exitEvent = outcome.events[2]!;
    expect(exitEvent.valueUsd).toBeCloseTo(1100, 8);
    expect(exitEvent.feesUsd).toBeCloseTo(25, 8);
    expect(exitEvent.price).toBe(110);

    // HODL benchmark: 500 × (110/100) + 500 = 1050 → IL-vs-HODL = 1100 − 1050 = 50.
    const analytics = computePositionAnalytics(
      {
        depositedUsd: closed.depositedUsd,
        currentValueUsd: closed.currentValueUsd,
        cumulativeFeesClaimedUsd: closed.cumulativeFeesClaimedUsd,
        entryPriceUsd: closed.entryPriceUsd,
        entryAmountXUsd: closed.entryAmountXUsd,
        entryAmountYUsd: closed.entryAmountYUsd,
        openedAtMs: closed.timestamp,
        outOfRangeSinceMs: closed.outOfRangeSince,
      },
      110,
      Date.now(),
    );
    expect(analytics.hodlValueUsd).toBeCloseTo(1050, 6);
    expect(analytics.ilVsHodlUsd).toBeCloseTo(50, 6);
  });

  it("EXIT with non-finite realized PnL writes no signal outcome; finite realized does", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const outcomeCalls: Array<{ snapshotId: number; pnlUsd: number }> = [];
        const spyDb = {
          ...db,
          recordSignalOutcome: (snapshotId: number, pnlUsd: number) =>
            db.recordSignalOutcome(snapshotId, pnlUsd).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  outcomeCalls.push({ snapshotId, pnlUsd });
                }),
              ),
            ),
        };
        const paperDeps = {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
          db: spyDb,
          trackedPositions,
          strategy: paperStrategy,
          entryStrategySpec: "spot" as const,
        };
        const saveSnapshot = (timestamp: number) =>
          db.saveSignalSnapshot({
            poolAddress: "pool1",
            timestamp,
            feeIlRatio: 1.5,
            volumeAuthenticity: 0.85,
            binUtilization: 0.6,
            tvlUsd: 100_000,
            tvlVelocity: 0,
            volatilityStddev: 2,
            binStep: 10,
            action: "ENTER",
            confidence: 0.8,
          });

        // Non-finite realized (NaN mark): no training label may be written.
        const sidNaN = yield* saveSnapshot(1_000_000);
        yield* executePaper(
          paperDeps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "test entry",
            positionSizeUsd: 1000,
          },
          pool,
          Date.now(),
          sidNaN,
        );
        const nanPos = [...trackedPositions.values()][0]!;
        nanPos.currentValueUsd = Number.NaN;
        const nanExit = yield* executePaper(
          paperDeps,
          { action: "EXIT", poolAddress: "pool1", confidence: 0.9, reasoning: "test exit" },
          pool,
        );
        const afterNaN = yield* db.getSignalSnapshots("pool1", 0, 2_000_000);
        const nanSnapshot = afterNaN.find((s) => s.timestamp === 1_000_000);

        // Positive control: finite realized records exactly one outcome.
        const sidOk = yield* saveSnapshot(1_500_000);
        yield* executePaper(
          paperDeps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "test entry",
            positionSizeUsd: 1000,
          },
          pool,
          Date.now(),
          sidOk,
        );
        const okPos = [...trackedPositions.values()][0]!;
        okPos.currentValueUsd = 1100;
        yield* executePaper(
          paperDeps,
          { action: "EXIT", poolAddress: "pool1", confidence: 0.9, reasoning: "test exit" },
          pool,
        );
        const afterOk = yield* db.getSignalSnapshots("pool1", 0, 2_000_000);
        const okSnapshot = afterOk.find((s) => s.timestamp === 1_500_000);
        return { outcomeCalls, nanExit, nanSnapshot, okSnapshot };
      }),
      layer,
    );

    expect(outcome.nanExit.executed).toBe(true);
    // Neither call came from the NaN close; the single recorded call is the
    // finite positive control.
    expect(outcome.outcomeCalls).toHaveLength(1);
    expect(Number.isFinite(outcome.outcomeCalls[0]!.pnlUsd)).toBe(true);
    expect(outcome.nanSnapshot!.outcomePnlUsd).toBeNull();
    expect(outcome.okSnapshot!.outcomePnlUsd).not.toBeNull();
  });

  it("REBALANCE re-stamps the valuation anchor: no fabricated mark jump", async () => {
    // The P1 fabrication: re-centering the range kept the entry anchor, so
    // the CLMM math re-priced the original deposit across new bins (a $332
    // jump on a $1000 position with no price move). Re-stamping the anchor
    // at the live print keeps the mark continuous.
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const entryPool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* executePaper(
          {
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            runnerSwapCostPct: 0.005,
            feeCaptureHarvestCostUsd: 0.01,
            feeCaptureConversionCostPct: 0.05,
            harvestTxCostUsdEst: 0.001,
            db,
            trackedPositions,
            strategy: paperStrategy,
            entryStrategySpec: "spot",
          },
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "test entry",
            positionSizeUsd: 1000,
          },
          entryPool,
        );
        const pos = [...trackedPositions.values()][0]!;
        // Price drifts 100 → 110 with the old range; mark moves with it.
        pos.currentValueUsd = 1050;
        yield* db.savePosition(pos);
        const rebalanced = yield* executePaper(
          {
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            runnerSwapCostPct: 0.005,
            feeCaptureHarvestCostUsd: 0.01,
            feeCaptureConversionCostPct: 0.05,
            harvestTxCostUsdEst: 0.001,
            db,
            trackedPositions,
            strategy: paperStrategy,
            entryStrategySpec: "spot",
          },
          {
            action: "REBALANCE",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "test rebalance",
            rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5030, slippageBps: 50 },
          },
          { ...entryPool, activeBinId: 5010, currentPrice: 110 },
        );
        const updated = yield* db.getPosition(pos.positionId);
        return { rebalanced, updated };
      }),
      layer,
    );

    expect(outcome.rebalanced.executed).toBe(true);
    expect(outcome.updated).not.toBeNull();
    // Anchor re-stamped at the live print; entry economics untouched.
    expect(outcome.updated!.valuationAnchorPriceUsd).toBe(110);
    expect(outcome.updated!.valuationAnchorBinId).toBe(5010);
    expect(outcome.updated!.valuationAnchorValueUsd).toBe(1050);
    expect(outcome.updated!.entryPriceUsd).toBe(100);
    expect(outcome.updated!.depositedUsd).toBe(1000);
    expect(outcome.updated!.lowerBinId).toBe(4990);
    expect(outcome.updated!.upperBinId).toBe(5030);
    // Mark at the anchor print equals the anchor value: continuous, no jump.
    expect(
      paperClmmMarkUsd({
        depositedUsd: outcome.updated!.depositedUsd,
        entryPriceUsd: outcome.updated!.entryPriceUsd,
        anchorBinId: outcome.updated!.activeBinId,
        currentPrice: 110,
        lowerBinId: outcome.updated!.lowerBinId,
        upperBinId: outcome.updated!.upperBinId,
        binStep: 10,
        valuationAnchorPriceUsd: outcome.updated!.valuationAnchorPriceUsd,
        valuationAnchorBinId: outcome.updated!.valuationAnchorBinId,
        valuationAnchorValueUsd: outcome.updated!.valuationAnchorValueUsd,
      }),
    ).toBeCloseTo(1050, 6);
  });
  it("skips an EXIT that has no tracked target position", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const result = yield* executePaper(
          {
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            runnerSwapCostPct: 0.005,
            feeCaptureHarvestCostUsd: 0.01,
            feeCaptureConversionCostPct: 0.05,
            harvestTxCostUsdEst: 0.001,
            db,
            trackedPositions,
            strategy: paperStrategy,
            entryStrategySpec: "spot",
          },
          {
            action: "EXIT",
            poolAddress: "pool-without-position",
            confidence: 1,
            reasoning: "missing target",
          },
          {
            activeBinId: 5000,
            binStep: 10,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            currentPrice: 100,
          },
        );
        return { result, events: yield* db.getPositionEvents("pool-without-position") };
      }),
      layer,
    );
    expect(outcome.result.executed).toBe(false);
    expect(outcome.result.error).toContain("no tracked position");
    expect(outcome.events).toHaveLength(0);
  });
  it("charges rebalance costs immediately and deducts them once from paper PnL", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const cashFlows: number[] = [];
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };
    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const deps = {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_ZERO_HARVEST_GATE,
          db,
          trackedPositions,
          strategy: paperStrategy,
          entryStrategySpec: "spot" as const,
          rebalanceCostUsd: 7,
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          feeCaptureConversionCostPct: 0,
          harvestTxCostUsdEst: 0,
          // Explicitly zero the W3-FIDELITY components for the isolated
          // rebalance-cost test.
          paperPriorityFeeUsd: 0,
          paperRentLockLamports: 0,
          paperExitShortfallBps: 0,
          debitPaperCash: (sizeUsd: number): void => {
            cashFlows.push(-sizeUsd);
          },
          creditPaperCash: (creditUsd: number): void => {
            cashFlows.push(creditUsd);
          },
        };
        yield* executePaper(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "test entry",
            positionSizeUsd: 1000,
          },
          pool,
        );
        const pos = [...trackedPositions.values()][0]!;
        const rebalance = yield* executePaper(
          deps,
          {
            action: "REBALANCE",
            poolAddress: "pool1",
            positionId: pos.positionId,
            confidence: 0.8,
            reasoning: "test rebalance",
            rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5030, slippageBps: 50 },
          },
          pool,
        );
        const marked = trackedPositions.get(pos.positionId)!;
        marked.currentValueUsd = 1050;
        yield* db.savePosition(marked);
        const exit = yield* executePaper(
          deps,
          {
            action: "EXIT",
            poolAddress: "pool1",
            positionId: pos.positionId,
            confidence: 1,
            reasoning: "test exit",
          },
          pool,
        );
        return {
          rebalance,
          exit,
          closed: yield* db.getClosedPositions(),
          events: yield* db.getPositionEvents("pool1"),
          cashFlows,
        };
      }),
      layer,
    );
    expect(outcome.rebalance.executed).toBe(true);
    expect(outcome.exit.executed).toBe(true);
    expect(outcome.cashFlows).toEqual([-1000, -7, 1050]);
    expect(outcome.closed[0]?.realizedPnlUsd).toBeCloseTo(43, 8);
    const rebalanceEvent = outcome.events.find((event) => event.event === "REBALANCE");
    expect(rebalanceEvent?.metadata).toContain('"modeledCostUsd":7');
  });

  it("credits compounded fees once when the paper position closes", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const cashFlows: number[] = [];
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };
    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const deps = {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_ZERO_HARVEST_GATE,
          db,
          trackedPositions,
          strategy: paperStrategy,
          entryStrategySpec: "spot" as const,
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          feeCaptureConversionCostPct: 0,
          harvestTxCostUsdEst: 0,
          paperPriorityFeeUsd: 0,
          paperRentLockLamports: 0,
          paperExitShortfallBps: 0,
          debitPaperCash: (sizeUsd: number): void => {
            cashFlows.push(-sizeUsd);
          },
          creditPaperCash: (creditUsd: number): void => {
            cashFlows.push(creditUsd);
          },
        };
        yield* executePaper(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "test entry",
            positionSizeUsd: 1000,
          },
          pool,
        );
        const pos = [...trackedPositions.values()][0]!;
        pos.cumulativeFeesClaimedUsd = 10;
        yield* db.savePosition(pos);
        yield* executePaper(
          deps,
          {
            action: "REBALANCE",
            poolAddress: "pool1",
            positionId: pos.positionId,
            confidence: 0.8,
            reasoning: "compound fees",
            rebalanceParams: {
              newLowerBinId: 4990,
              newUpperBinId: 5030,
              slippageBps: 50,
              topUp: { amountXAtomic: 0n, amountYAtomic: 0n },
              topUpUsd: 10,
            },
          },
          pool,
        );
        const closed = yield* executePaper(
          deps,
          {
            action: "EXIT",
            poolAddress: "pool1",
            positionId: pos.positionId,
            confidence: 1,
            reasoning: "test exit",
          },
          pool,
        );
        return {
          closed,
          position: (yield* db.getClosedPositions())[0],
          events: yield* db.getPositionEvents("pool1"),
          cashFlows,
        };
      }),
      layer,
    );
    expect(outcome.closed.executed).toBe(true);
    expect(outcome.cashFlows).toEqual([-1000, 1010]);
    expect(outcome.position?.realizedPnlUsd).toBeCloseTo(10, 8);
    const rebalanceEvent = outcome.events.find((event) => event.event === "REBALANCE");
    expect(rebalanceEvent?.metadata).toContain('"compounded":true');
  });

  it("skips a REBALANCE that has no tracked target position", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const result = yield* executePaper(
          {
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            runnerSwapCostPct: 0.005,
            feeCaptureHarvestCostUsd: 0.01,
            feeCaptureConversionCostPct: 0.05,
            harvestTxCostUsdEst: 0.001,
            db,
            trackedPositions,
            strategy: paperStrategy,
            entryStrategySpec: "spot",
          },
          {
            action: "REBALANCE",
            poolAddress: "pool-without-position",
            confidence: 1,
            reasoning: "missing target",
            rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5030, slippageBps: 50 },
          },
          {
            activeBinId: 5000,
            binStep: 10,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            currentPrice: 100,
          },
        );
        return { result, events: yield* db.getPositionEvents("pool-without-position") };
      }),
      layer,
    );
    expect(outcome.result.executed).toBe(false);
    expect(outcome.result.error).toContain("no tracked position");
    expect(outcome.events).toHaveLength(0);
  });

  it("targets one of multiple same-pool positions by positionId", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };
    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const deps = {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_ZERO_HARVEST_GATE,
          db,
          trackedPositions,
          strategy: paperStrategy,
          entryStrategySpec: "spot" as const,
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
        };
        yield* executePaper(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 1,
            reasoning: "first",
            positionSizeUsd: 100,
          },
          pool,
        );
        yield* executePaper(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 1,
            reasoning: "second",
            positionSizeUsd: 200,
          },
          pool,
        );
        const positions = [...trackedPositions.values()];
        const target = positions[1]!;
        const exit = yield* executePaper(
          deps,
          {
            action: "EXIT",
            poolAddress: "pool1",
            positionId: target.positionId,
            confidence: 1,
            reasoning: "targeted exit",
          },
          pool,
        );
        return {
          exit,
          active: yield* db.getAllPositions(),
          closed: yield* db.getClosedPositions(),
        };
      }),
      layer,
    );
    expect(outcome.exit.executed).toBe(true);
    expect(outcome.active).toHaveLength(1);
    expect(outcome.closed).toHaveLength(1);
    expect(outcome.closed[0]?.positionId).not.toBe(outcome.active[0]?.positionId);
    expect(outcome.closed[0]?.positionId).toBeDefined();
  });
});

// ─── Live REBALANCE inline-claim accounting ──────────────────────────────────

function makeLiveAdapter(overrides: Partial<AdapterApi> = {}): AdapterApi {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return {
    hasWallet: () => true,
    getWalletAddress: () => "Wallet111",
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
    getPoolState: () => Effect.fail(new Error("not used")),
    getBinArray: () => Effect.fail(new Error("not used")),
    getPositions: () => Effect.succeed([]),
    getAllWalletPositions: () => Effect.succeed([]),
    simulateRebalance: () =>
      Effect.succeed({
        estimatedFeesUsd: 0,
        estimatedCostUsd: 0,
        netBenefitUsd: 0,
        source: "pool-heuristic" as const,
      }),
    enterPosition: (
      _poolAddress: string,
      _lowerBinId: number,
      _upperBinId: number,
      positionSizeUsd: number,
    ) =>
      Effect.succeed({
        positionPubKey: "pos-1",
        txSignature: "tx-enter",
        depositMode: "two-sided" as const,
        amountXUsd: positionSizeUsd / 2,
        amountYUsd: positionSizeUsd / 2,
        // Measured entry overhead (rent + fee): a stored 0 reads as
        // legacy-unmeasured and the ledger books such closes as n/a.
        entryOverheadUsd: 3,
      }),
    exitPosition: () => Effect.succeed({ txSignature: "tx-exit" }),
    // Atomic rebalance (Wave 6): the SDK rebalancePosition instruction
    // preserves the position account, so the same pubkey comes back.
    rebalancePosition: () =>
      Effect.succeed({ positionPubKey: "pos-1", txSignatures: ["tx-rebalance"] }),
    claimFees: () =>
      Effect.succeed({
        txSignature: "tx-claim",
        feeX: 0,
        feeY: 25_000_000, // 25 USDC raw (6 decimals)
        platformFeeX: 0,
        platformFeeY: 0,
        netFeeX: 0,
        netFeeY: 25_000_000,
        netFeesUsd: 25, // mint-based USD of the net claim
      }),
    claimRewards: () =>
      Effect.succeed({
        skipped: true,
        skipReason: "no pending rewards",
        txSignatures: [],
        rewards: [],
      }),
    discoverPools: () => Effect.succeed([]),
    reportFeeCollection: () => Effect.void,
    swapUSDCForSOL: () => Effect.void,
    getTokenBalance: () => Effect.succeed(0n),
    getTokenPrices: () => Effect.succeed({}),
    getTokenDecimals: () => Effect.succeed(9),
    quoteSwapUSDCForToken: () => Effect.succeed({}),
    swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
    ...overrides,
  } as AdapterApi;
}

type ExitResult = Effect.Success<ReturnType<AdapterApi["exitPosition"]>>;

/**
 * Full-contract `exitPosition` result with neutral defaults. Absent amounts
 * mean "unresolved" to the program (NULL realized path), so tests that assert
 * a concrete realized value MUST override `withdrawnUsd` (and any swept fees /
 * rewards) — this mirrors the real adapter's fail-closed pricing.
 */
function exitResult(overrides: Partial<ExitResult> = {}): ExitResult {
  return {
    txSignature: "tx-exit",
    txSignatures: ["tx-exit"],
    withdrawnXAtomic: "0",
    withdrawnYAtomic: "0",
    withdrawnUsd: null,
    pendingFeeXAtomic: "0",
    pendingFeeYAtomic: "0",
    pendingFeeUsd: null,
    sweptRewards: [],
    ...overrides,
  };
}

const liveStrategy: StrategyApi = {
  computeMetrics: () => {
    throw new Error("not used");
  },
  checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
  computeBinUtilization: () => 1,
  computeFeeIlRatio: () => 1,
  recommendBinRange: (activeBinId: number) => ({
    lowerBinId: activeBinId - 20,
    upperBinId: activeBinId + 20,
  }),
  passesPreFilter: () => true,
};

const liveRevenueConfig: RevenueConfigApi = {
  getConfig: () =>
    Effect.succeed({
      tier: "free",
      platformFeeRate: 0,
      revenueShareEnabled: false,
      revenueShareOperatorPct: 0,
      feeWalletAddress: "",
    }),
  refreshConfig: () =>
    Effect.succeed({
      tier: "free",
      platformFeeRate: 0,
      revenueShareEnabled: false,
      revenueShareOperatorPct: 0,
      feeWalletAddress: "",
    }),
};

const liveEntryPrep: EntryPrepApi = { prepareEntryTokens: () => Effect.succeed(undefined) };

describe("live lifecycle PnL accounting", () => {
  it("ENTER stores entry basis; REBALANCE inline claim accumulates fees + events; EXIT realizes PnL", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const deps = {
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_ZERO_HARVEST_GATE,
          // The REBALANCE claimed the $25 inline (netFeesUsd: 25). At EXIT
          // the position's withdrawn value is $1100 with NO new pending fees
          // (they were already swept by the rebalance claim) → realized =
          // 1100 + 25 (prior) − 1000 (basis) = 125.
          adapter: makeLiveAdapter({
            exitPosition: () =>
              Effect.succeed(
                exitResult({
                  withdrawnUsd: 1100,
                  withdrawnXAtomic: "11000000000",
                  pendingFeeUsd: 0,
                }),
              ),
          }),
          strategy: liveStrategy,
          db,
          revenueConfigSvc: liveRevenueConfig,
          trackedPositions,
          entryPrep: liveEntryPrep,
          solPriceUsd: 150,
          entryStrategySpec: "spot" as const,
        };

        // 1. ENTER $1000 at price 100.
        const enter = yield* executeLive(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "entry",
            positionSizeUsd: 1000,
          },
          pool,
        );
        expect(enter.executed).toBe(true);

        // 2. REBALANCE claims $25 USDC of fees inline, then re-ranges.
        const rebalance = yield* executeLive(
          deps,
          {
            action: "REBALANCE",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "re-range",
            rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5030, slippageBps: 50 },
          },
          pool,
        );
        expect(rebalance.executed).toBe(true);

        // Wave 6: the atomic rebalance preserves the position account — the
        // same pubkey, the entry basis and accrued fees all survive.
        const afterRebalance = trackedPositions.get("pos-1")!;
        expect(afterRebalance.positionPubKey).toBe("pos-1");
        expect(afterRebalance.lowerBinId).toBe(4990);
        expect(afterRebalance.upperBinId).toBe(5030);
        expect(afterRebalance.entryPriceUsd).toBe(100);
        expect(afterRebalance.entryAmountXUsd).toBeCloseTo(500, 8);
        expect(afterRebalance.entryAmountYUsd).toBeCloseTo(500, 8);
        expect(afterRebalance.cumulativeFeesClaimedUsd).toBeCloseTo(25, 8);

        // 3. Price moves 100 → 110; position marked to $1100.
        const pos = trackedPositions.get("pos-1")!;
        pos.currentValueUsd = 1100;
        yield* db.savePosition(pos);

        // 4. EXIT realizes the PnL on-chain.
        const exit = yield* executeLive(
          deps,
          { action: "EXIT", poolAddress: "pool1", confidence: 0.9, reasoning: "exit" },
          { ...pool, currentPrice: 110 },
        );
        expect(exit.executed).toBe(true);

        const closed = yield* db.getClosedPositions();
        const active = yield* db.getAllPositions();
        const events = yield* db.getPositionEvents("pool1");
        return { closed, active, events, tracked: trackedPositions.get("pos-1") };
      }),
      layer,
    );

    expect(outcome.active).toHaveLength(0);
    expect(outcome.tracked).toBeUndefined();
    expect(outcome.closed).toHaveLength(1);

    const closed = outcome.closed[0]!;
    expect(closed.entryPriceUsd).toBe(100);
    expect(closed.entryAmountXUsd).toBeCloseTo(500, 8);
    expect(closed.entryAmountYUsd).toBeCloseTo(500, 8);
    expect(closed.cumulativeFeesClaimedUsd).toBeCloseTo(25, 8);
    expect(closed.realizedPnlUsd).toBeCloseTo(125, 8);
    expect(closed.closedAt).not.toBeNull();

    expect(outcome.events.map((e) => e.event)).toEqual(["ENTER", "CLAIM", "REBALANCE", "EXIT"]);
    const claimEvent = outcome.events[1]!;
    expect(claimEvent.feesUsd).toBeCloseTo(25, 8);
    const rebalanceEvent = outcome.events[2]!;
    expect(rebalanceEvent.metadata).toContain("4990");
  });

  it("stamps fillVerified=false on the ENTER event and records a warning when the fill read was unverified", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const recorded: RecordedMemory[] = [];
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* executeLive(
          {
            runnerSwapCostPct: 0,
            feeCaptureHarvestCostUsd: 0,
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            harvestGate: TEST_ZERO_HARVEST_GATE,
            adapter: makeLiveAdapter({
              enterPosition: (_pool: string, _lower: number, _upper: number, size: number) =>
                Effect.succeed({
                  positionPubKey: "pos-1",
                  txSignature: "tx-enter",
                  depositMode: "two-sided" as const,
                  amountXUsd: size / 2,
                  amountYUsd: size / 2,
                  entryOverheadUsd: 3,
                  fillVerified: false,
                }),
            }),
            strategy: liveStrategy,
            db,
            revenueConfigSvc: liveRevenueConfig,
            trackedPositions,
            entryPrep: liveEntryPrep,
            solPriceUsd: 150,
            entryStrategySpec: "spot" as const,
            memory: makeMemory({
              upsert: (entry) =>
                Effect.sync(() => {
                  recorded.push({
                    category: entry.category,
                    content: entry.content,
                    poolAddress: entry.poolAddress,
                  });
                }),
            }),
          },
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "entry",
            positionSizeUsd: 1000,
          },
          pool,
        );
        return yield* db.getPositionEvents("pool1");
      }),
      layer,
    );

    const enterEvent = outcome.find((e) => e.event === "ENTER")!;
    const metadata = JSON.parse(enterEvent.metadata ?? "{}");
    expect(metadata.fillVerified).toBe(false);
    expect(
      recorded.some(
        (entry) => entry.category === "warning" && entry.content.includes("fillVerified=false"),
      ),
    ).toBe(true);
  });

  it("stamps fillVerified=true on the ENTER event with no warning when the fill was verified", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const recorded: RecordedMemory[] = [];
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* executeLive(
          {
            runnerSwapCostPct: 0,
            feeCaptureHarvestCostUsd: 0,
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            harvestGate: TEST_ZERO_HARVEST_GATE,
            adapter: makeLiveAdapter({
              enterPosition: (_pool: string, _lower: number, _upper: number, size: number) =>
                Effect.succeed({
                  positionPubKey: "pos-1",
                  txSignature: "tx-enter",
                  depositMode: "two-sided" as const,
                  amountXUsd: size / 2,
                  amountYUsd: size / 2,
                  entryOverheadUsd: 3,
                  fillVerified: true,
                }),
            }),
            strategy: liveStrategy,
            db,
            revenueConfigSvc: liveRevenueConfig,
            trackedPositions,
            entryPrep: liveEntryPrep,
            solPriceUsd: 150,
            entryStrategySpec: "spot" as const,
            memory: makeMemory({
              upsert: (entry) =>
                Effect.sync(() => {
                  recorded.push({
                    category: entry.category,
                    content: entry.content,
                    poolAddress: entry.poolAddress,
                  });
                }),
            }),
          },
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "entry",
            positionSizeUsd: 1000,
          },
          pool,
        );
        return yield* db.getPositionEvents("pool1");
      }),
      layer,
    );

    const enterEvent = outcome.find((e) => e.event === "ENTER")!;
    const metadata = JSON.parse(enterEvent.metadata ?? "{}");
    expect(metadata.fillVerified).toBe(true);
    expect(recorded.filter((entry) => entry.category === "warning")).toHaveLength(0);
  });

  // ── Exit-sweep realized-PnL accounting (Oracle-locked ordering) ─────────
  //
  // Each scenario ENTERs a live $1000 position (500/500 @ price 100, basis
  // 1000), optionally seeds prior fee/compound state, then EXITs with a
  // full-contract exitPosition result and asserts the realized economics.

  async function runLiveExitScenario(options: {
    exit: ExitResult;
    seed?: (pos: PositionRecord) => void;
    /** Route through the chain-attribution EXIT path (autonomous execution). */
    attributed?: boolean;
    /** Live close-cost knobs (absent = a deliberate zero-cost pin: these
     *  scenarios assert attribution/plumbing, not close economics). */
    costs?: {
      runnerSwapCostPct?: number;
      feeCaptureHarvestCostUsd?: number;
      harvestTxCostUsdEst?: number;
    };
    /** Persist an entry signal snapshot and attach it to the position. */
    withSignalSnapshot?: boolean;
  }) {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tokenX: "So11111111111111111111111111111111111111112",
      tokenY: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      currentPrice: 100,
    };
    return runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const deps = {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: options.costs?.runnerSwapCostPct ?? 0,
          feeCaptureHarvestCostUsd: options.costs?.feeCaptureHarvestCostUsd ?? 0,
          harvestGate: {
            ...TEST_ZERO_HARVEST_GATE,
            harvestTxCostUsdEst: options.costs?.harvestTxCostUsdEst ?? 0,
          },
          adapter: makeLiveAdapter({ exitPosition: () => Effect.succeed(options.exit) }),
          strategy: liveStrategy,
          db,
          revenueConfigSvc: liveRevenueConfig,
          trackedPositions,
          entryPrep: liveEntryPrep,
          solPriceUsd: 150,
          // #620: SOL-denominated PnL keys off the validated live cycle price
          // only — the config price above no longer denominates it.
          cycleSolPriceUsd: 150,
          entryStrategySpec: "spot" as const,
          ...(options.attributed === true
            ? {
                autonomous: {
                  mode: "live" as const,
                  walletAddress: "Wallet111",
                  agentInstanceId: "agent-test",
                  settlementMaxPendingMs: 600_000,
                  settlementDustUsd: 0.1,
                },
              }
            : undefined),
        };
        const enter = yield* executeLive(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "entry",
            positionSizeUsd: 1000,
          },
          pool,
        );
        expect(enter.executed).toBe(true);
        const pos = trackedPositions.get("pos-1")!;
        if (options.seed) options.seed(pos);
        yield* db.savePosition(pos);
        if (options.withSignalSnapshot === true) {
          const sid = yield* db.saveSignalSnapshot({
            poolAddress: "pool1",
            timestamp: Date.now(),
            feeIlRatio: 1,
            volumeAuthenticity: 0.9,
            binUtilization: 0.5,
            tvlUsd: 1000,
            tvlVelocity: 0,
            volatilityStddev: 0,
            binStep: 10,
            action: "ENTER",
            confidence: 0.8,
          });
          pos.entrySignalSnapshotId = sid;
          yield* db.savePosition(pos);
        }
        const exit = yield* executeLive(
          deps,
          { action: "EXIT", poolAddress: "pool1", confidence: 0.9, reasoning: "exit" },
          pool,
        );
        expect(exit.executed).toBe(true);
        const closed = yield* db.getClosedPositions();
        const events = yield* db.getPositionEvents("pool1");
        const feeClaims = yield* db.getUnreportedFeeClaims();
        const signalSnapshots = yield* db.getSignalSnapshots("pool1", 0, Date.now() + 60_000);
        const settlementJobs = yield* db.listSettlementJobs("Wallet111", "agent-test");
        const position = yield* db.getPosition("pos-1");
        return { closed, events, feeClaims, signalSnapshots, settlementJobs, position };
      }),
      layer,
    );
  }

  async function runFailedLiveExit(outcome: "unknown" | "not_submitted") {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    let exitCalls = 0;
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };
    return runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const deps = {
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_ZERO_HARVEST_GATE,
          adapter: makeLiveAdapter({
            exitPosition: () => {
              exitCalls += 1;
              return Effect.fail(
                new PositionCloseError({
                  message: "close failed",
                  poolAddress: "pool1",
                  positionPubKey: "pos-1",
                  outcome,
                  stage: outcome === "unknown" ? "confirm" : "build",
                  confirmedTxSignatures: outcome === "unknown" ? ["sig-1"] : [],
                  submittedTxSignature: outcome === "unknown" ? "sig-2" : null,
                  failedIndex: outcome === "unknown" ? 1 : null,
                  transactionCount: outcome === "unknown" ? 2 : 0,
                }),
              );
            },
          }),
          strategy: liveStrategy,
          db,
          revenueConfigSvc: liveRevenueConfig,
          trackedPositions,
          entryPrep: liveEntryPrep,
          solPriceUsd: 150,
          entryStrategySpec: "spot" as const,
        };
        yield* executeLive(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "entry",
            positionSizeUsd: 1000,
          },
          pool,
        );
        const exit = yield* executeLive(
          deps,
          { action: "EXIT", poolAddress: "pool1", confidence: 0.9, reasoning: "exit" },
          pool,
        );
        const repeated =
          outcome === "unknown"
            ? yield* executeLive(
                deps,
                { action: "EXIT", poolAddress: "pool1", confidence: 0.9, reasoning: "exit" },
                pool,
              )
            : null;
        return {
          exit,
          repeated,
          exitCalls,
          active: yield* db.getAllPositions(),
          pending: yield* db.getPendingCloseVerificationPositions(),
          events: yield* db.getPositionEvents("pool1"),
          tracked: trackedPositions.get("pos-1"),
        };
      }),
      layer,
    );
  }

  it("does not broadcast an EXIT when the durable position row is missing", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>([
      [
        "map-only",
        makePosition({
          positionId: "map-only",
          positionPubKey: "map-only",
          poolAddress: "pool1",
        }),
      ],
    ]);
    let exitCalls = 0;
    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const exit = yield* executeLive(
          {
            runnerSwapCostPct: 0,
            feeCaptureHarvestCostUsd: 0,
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            harvestGate: TEST_ZERO_HARVEST_GATE,
            adapter: makeLiveAdapter({
              exitPosition: () => {
                exitCalls += 1;
                return Effect.succeed(exitResult({ withdrawnUsd: 1_000 }));
              },
            }),
            strategy: liveStrategy,
            db,
            revenueConfigSvc: liveRevenueConfig,
            trackedPositions,
            entryPrep: liveEntryPrep,
            solPriceUsd: 150,
            entryStrategySpec: "spot" as const,
          },
          { action: "EXIT", poolAddress: "pool1", confidence: 0.9, reasoning: "exit" },
          {
            activeBinId: 5000,
            binStep: 10,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            currentPrice: 100,
          },
        );
        return {
          exit,
          pending: yield* db.getPendingCloseVerificationPositions(),
          marker: trackedPositions.get("map-only")?.closePendingVerificationAt,
        };
      }),
      layer,
    );
    expect(outcome.exit.executed).toBe(false);
    expect(outcome.exit.error).toContain("Unable to persist pending close verification");
    expect(outcome.pending).toEqual([]);
    expect(outcome.marker).toBeUndefined();
    expect(exitCalls).toBe(0);
  });

  it("keeps an unknown close tracked as pending exposure and suppresses another send", async () => {
    const outcome = await runFailedLiveExit("unknown");
    expect(outcome.exit.executed).toBe(false);
    expect(outcome.active).toEqual([]);
    expect(outcome.pending).toEqual(["pos-1"]);
    expect(outcome.tracked?.closePendingVerificationAt).toEqual(expect.any(Number));
    expect(outcome.repeated?.skipped).toBe(true);
    expect(outcome.exit.pendingVerification).toBe(true);
    expect(outcome.exitCalls).toBe(1);
    const attempt = outcome.events.find((event) => event.event === "EXIT_ATTEMPT");
    expect(attempt?.metadata).toContain("sig-1");
    expect(attempt?.metadata).toContain("sig-2");
  });

  it("clears pending state when the close was deterministically not submitted", async () => {
    const outcome = await runFailedLiveExit("not_submitted");
    expect(outcome.exit.executed).toBe(false);
    expect(outcome.active).toHaveLength(1);
    expect(outcome.pending).toEqual([]);
    expect(outcome.tracked?.closePendingVerificationAt).toBeNull();
  });

  it("debits live close costs from realized PnL and records modeledCostsUsd", async () => {
    // Flat GROSS close: withdrawn 1000 against a 1000 basis. The exit swap and
    // the entry/exit transactions are spent on-chain but carried by no measured
    // USD amount, so the ledger must book them as a loss — before this, the
    // live figure was gross and REALIZED_PNL_HALT / the pool kill switch read
    // an optimistic number.
    const outcome = await runLiveExitScenario({
      costs: {
        runnerSwapCostPct: 0.005,
        feeCaptureHarvestCostUsd: 0.01,
        harvestTxCostUsdEst: 0.01,
      },
      exit: exitResult({ withdrawnUsd: 1000, withdrawnXAtomic: "5000000000", pendingFeeUsd: 0 }),
    });

    const closed = outcome.closed[0]!;
    // 0.005 × 1000 exit swap + 2 × 0.01 gas (+ ~0 harvest accrual at age ~0).
    const expectedCostsUsd = 5 + 0.02;
    expect(closed.realizedPnlUsd).toBeCloseTo(-expectedCostsUsd, 6);

    const exitEvent = outcome.events.find((e) => e.event === "EXIT")!;
    const metadata = JSON.parse(exitEvent.metadata ?? "{}");
    expect(metadata.modeledCostsUsd).toBeCloseTo(expectedCostsUsd, 6);
  });

  it("persists every confirmed close signature for chain reconciliation", async () => {
    const outcome = await runLiveExitScenario({
      exit: exitResult({
        txSignature: "close-sig-1",
        txSignatures: ["close-sig-1", "close-sig-2"],
        withdrawnUsd: 1000,
      }),
    });

    const exitEvent = outcome.events.find((event) => event.event === "EXIT")!;
    const metadata = JSON.parse(exitEvent.metadata ?? "{}");
    expect(metadata.txSignature).toBe("close-sig-1");
    expect(metadata.txSignatures).toEqual(["close-sig-1", "close-sig-2"]);
  });

  it("exit before the claim gate sweeps unclaimed fees into realized PnL (the live-bug pin)", async () => {
    // Position accrued $25 of fees but was exited before the 24h claim gate,
    // so cumulativeFeesClaimedUsd is still 0. withdrawn = principal + the $25
    // swept at close → realized = 1025 + 0 − 1000 = 25 = pendingFeeUsd.
    const outcome = await runLiveExitScenario({
      exit: exitResult({
        withdrawnUsd: 1025,
        withdrawnXAtomic: "5000000000",
        withdrawnYAtomic: "525000000",
        pendingFeeYAtomic: "25000000", // 25 USDC (6 decimals)
        pendingFeeUsd: 25,
      }),
    });

    const closed = outcome.closed[0]!;
    expect(closed.realizedPnlUsd).toBeCloseTo(25, 8);

    const exitEvent = outcome.events.find((e) => e.event === "EXIT")!;
    expect(exitEvent.feesUsd).toBeCloseTo(25, 8); // post-credit lifetime fees ≠ 0
    expect(exitEvent.valueUsd).toBeCloseTo(1025, 8);

    // A fee-claim record tagged as an exit sweep (CLAIM event + fee_claims row).
    const sweepClaim = outcome.events.find(
      (e) => e.event === "CLAIM" && JSON.parse(e.metadata ?? "{}").kind === "exit_sweep",
    )!;
    expect(sweepClaim).toBeDefined();
    expect(sweepClaim.feesUsd).toBeCloseTo(25, 8);
    expect(outcome.feeClaims.some((c) => c.txSignature?.startsWith("exit-sweep:"))).toBe(true);
  });

  it("exit after a prior claim realizes prior + swept fees; the sweep records only the new fees", async () => {
    // Prior claim F1 = $10 already in cumulativeFeesClaimedUsd. At exit, $25
    // more (F2) is unclaimed and swept. realized = withdrawn(1025) + F1(10) −
    // basis(1000) = 35 = F1 + F2.
    const outcome = await runLiveExitScenario({
      seed: (pos) => {
        pos.cumulativeFeesClaimedUsd = 10;
      },
      exit: exitResult({
        withdrawnUsd: 1025,
        withdrawnXAtomic: "5000000000",
        withdrawnYAtomic: "25000000",
        pendingFeeYAtomic: "25000000",
        pendingFeeUsd: 25,
      }),
    });

    const closed = outcome.closed[0]!;
    expect(closed.realizedPnlUsd).toBeCloseTo(35, 8);
    expect(closed.cumulativeFeesClaimedUsd).toBeCloseTo(35, 8); // 10 prior + 25 swept

    const sweepClaim = outcome.events.find(
      (e) => e.event === "CLAIM" && JSON.parse(e.metadata ?? "{}").kind === "exit_sweep",
    )!;
    expect(sweepClaim.feesUsd).toBeCloseTo(25, 8); // sweep records F2 only
  });

  it("exit after compounding realizes F1+F2 exactly once, never F1+2F2", async () => {
    // F1 = $10 was claimed AND recompounded: basis rises 1000 → 1010 and the
    // $10 is in cumulativeFeesClaimedUsd. At exit $25 more (F2) is swept.
    // withdrawn = 1035 (principal incl. recompounded F1 + F2).
    // realized = 1035 + 10 (prior) − 1010 (basis) = 35 = F1 + F2.
    // The pre-crediting regression would give 1035 + (10+25) − 1010 = 60.
    const outcome = await runLiveExitScenario({
      seed: (pos) => {
        const compounded = applyCompoundToCostBasis({
          depositedUsd: pos.depositedUsd,
          currentValueUsd: pos.currentValueUsd,
          highestValueUsd: pos.highestValueUsd,
          compoundedFeesUsd: 10,
        });
        pos.depositedUsd = compounded.depositedUsd; // 1010
        pos.currentValueUsd = compounded.currentValueUsd;
        pos.highestValueUsd = compounded.highestValueUsd;
        pos.cumulativeFeesClaimedUsd = 10;
      },
      exit: exitResult({
        withdrawnUsd: 1035,
        withdrawnXAtomic: "5000000000",
        withdrawnYAtomic: "35000000",
        pendingFeeYAtomic: "25000000",
        pendingFeeUsd: 25,
      }),
    });

    const closed = outcome.closed[0]!;
    expect(closed.realizedPnlUsd).toBeCloseTo(35, 8);
    expect(closed.realizedPnlUsd).not.toBeCloseTo(60, 8);
  });

  it("credits a priced reward at exit (post-compute) and records an exit_sweep_reward CLAIM", async () => {
    const outcome = await runLiveExitScenario({
      exit: exitResult({
        withdrawnUsd: 1000,
        withdrawnXAtomic: "5000000000",
        pendingFeeUsd: 0,
        sweptRewards: [{ mint: "RewardMint111", amountAtomic: 5_000_000, amountUsd: 7 }],
      }),
    });

    const closed = outcome.closed[0]!;
    // Exactly-once: the PRICED swept reward ($7) is part of the withdrawal, so it
    // enters realized via the rewards ARGUMENT (computed before the post-compute
    // credit). realized = withdrawn 1000 + fees 0 + (prior rewards 0 + swept 7) −
    // basis 1000 = 7. The same $7 is then credited to cumulativeRewardsClaimedUsd
    // for APR/display only — the two never sum together into realized again.
    expect(closed.realizedPnlUsd).toBeCloseTo(7, 8);
    expect(closed.cumulativeRewardsClaimedUsd).toBeCloseTo(7, 8);

    const rewardClaim = outcome.events.find(
      (e) => e.event === "CLAIM" && JSON.parse(e.metadata ?? "{}").kind === "exit_sweep_reward",
    )!;
    expect(rewardClaim).toBeDefined();
    expect(rewardClaim.valueUsd).toBeCloseTo(7, 8);
  });

  it("records an unpriceable reward with null USD, leaves realized unresolved, still closes", async () => {
    const outcome = await runLiveExitScenario({
      exit: exitResult({
        withdrawnUsd: 1000,
        withdrawnXAtomic: "5000000000",
        pendingFeeUsd: 0,
        sweptRewards: [{ mint: "ExoticMint", amountAtomic: 1_000, amountUsd: null }],
      }),
    });

    const closed = outcome.closed[0]!;
    expect(closed.closedAt).not.toBeNull();
    // An unpriced swept reward is unknown value inside the withdrawal, so
    // realized stays unresolved (n/a) rather than booking a figure that
    // silently omits the reward.
    expect(closed.realizedPnlUsd).toBeNull();
    // Unpriceable reward is NOT credited to cumulativeRewardsClaimedUsd.
    expect(closed.cumulativeRewardsClaimedUsd).toBeCloseTo(0, 8);

    const rewardClaim = outcome.events.find(
      (e) => e.event === "CLAIM" && JSON.parse(e.metadata ?? "{}").kind === "exit_sweep_reward",
    )!;
    expect(rewardClaim).toBeDefined();
    expect(rewardClaim.valueUsd).toBeNull();
  });

  it("records the priced partial sum when one swept reward is unpriced (attributed path)", async () => {
    // $7 priced + one unpriced reward swept. creditSweptRewards credits the
    // $7 to cumulativeRewardsClaimedUsd; the CLAIM event must record that SAME
    // partial sum so settlement finalization subtracts the full credited sweep
    // instead of double-counting it as a prior reward.
    const outcome = await runLiveExitScenario({
      attributed: true,
      exit: exitResult({
        withdrawnUsd: 1000,
        withdrawnXAtomic: "5000000000",
        tokenXMint: "So11111111111111111111111111111111111111112",
        tokenYMint: USDC_MINT,
        pendingFeeUsd: 0,
        sweptRewards: [
          { mint: "RewardMint111", amountAtomic: 5_000_000, amountUsd: 7 },
          { mint: "ExoticMint", amountAtomic: 1_000, amountUsd: null },
        ],
      }),
    });

    const closed = outcome.closed[0]!;
    expect(closed.realizedPnlUsd).toBeNull();
    expect(closed.cumulativeRewardsClaimedUsd).toBeCloseTo(7, 8);

    const rewardClaim = outcome.events.find(
      (e) => e.event === "CLAIM" && JSON.parse(e.metadata ?? "{}").kind === "exit_sweep_reward",
    )!;
    expect(rewardClaim).toBeDefined();
    expect(rewardClaim.valueUsd).toBeCloseTo(7, 8);
  });

  it("attributes the sweep credit on the autonomous EXIT path (fees + rewards land on the row)", async () => {
    // Regression: the chain-attribution EXIT only wrote CLAIM events and never
    // credited the position, so every autonomous close kept $0.00 lifetime
    // fees (live: 82 swept closes, 0 credited) — which also zeroed the fee leg
    // of IL-dominance and misreported IL as always dominant.
    const outcome = await runLiveExitScenario({
      attributed: true,
      withSignalSnapshot: true,
      exit: exitResult({
        withdrawnUsd: 1000,
        withdrawnXAtomic: "5000000000",
        // Adapter lbPair mints matching the scan pool (SOL/USDC) — attribution
        // keys settlement jobs by these, never by scan-pool mints alone.
        tokenXMint: "So11111111111111111111111111111111111111112",
        tokenYMint: USDC_MINT,
        pendingFeeYAtomic: "4000000", // 4 USDC swept at close
        pendingFeeUsd: 3,
        sweptRewards: [{ mint: "RewardMint111", amountAtomic: 2_000_000, amountUsd: 1.5 }],
      }),
    });

    const closed = outcome.closed[0]!;
    // The attributed path books the SAME ledger realized figure as the
    // non-attributed path (net withdrawn + prior fees + swept-priced rewards
    // − basis − modeled costs; here 1000 + 0 + 1.5 − 1000 − 0 = 1.5), so the
    // row is fully valued at exit and the settlement finalize only fills
    // genuinely unpriced (null) rows — it never re-derives a non-null one.
    // Sweep amounts are still credited exactly once for APR/display/IL.
    expect(closed.realizedPnlUsd).toBeCloseTo(1.5, 8);
    expect(closed.cumulativeFeesClaimedUsd).toBeCloseTo(3, 8);
    expect(closed.cumulativeRewardsClaimedUsd).toBeCloseTo(1.5, 8);

    const sweepClaim = outcome.events.find(
      (e) => e.event === "CLAIM" && JSON.parse(e.metadata ?? "{}").kind === "exit_sweep",
    )!;
    expect(sweepClaim.feesUsd).toBeCloseTo(3, 8);

    // The attributed path also books the fee_claims row (the ledger path
    // always did): without it the sweep is visible in events but invisible to
    // every fee-claims consumer, and the last live row was 2026-09-07.
    expect(outcome.feeClaims.some((c) => c.txSignature?.startsWith("exit-sweep:"))).toBe(true);

    // The entry signal's outcome is recorded at exit (mirrors the ledger
    // path): it must not depend on settlement finalization completing.
    expect(outcome.signalSnapshots[0]?.outcomePnlUsd).toBeCloseTo(1.5, 8);

    // Writer↔auditor agreement on the PERSISTED legs: re-derive realized
    // from the EXIT event the writer actually persisted (value + metadata
    // modeled costs) and the closed row — if the writer stopped persisting
    // modeledCostsUsd/cost basis, this fails instead of passing on
    // hand-built legs.
    const exitEvent = outcome.events.find((e) => e.event === "EXIT")!;
    // SAFETY: the EXIT metadata JSON written by the writer under test carries
    // modeledCostsUsd; the cast only reads that one numeric field.
    const exitMeta = JSON.parse(exitEvent.metadata ?? "{}") as {
      modeledCostsUsd?: number;
      entryOverheadUsd?: number;
    };
    const sweepFeeUsd = outcome.events
      .filter((e) => e.event === "CLAIM" && JSON.parse(e.metadata ?? "{}").kind === "exit_sweep")
      .reduce((sum, e) => sum + (e.feesUsd ?? 0), 0);
    const finding = auditRow({
      positionId: closed.positionId,
      closedAt: closed.closedAt,
      positionPubKey: closed.positionPubKey,
      depositedUsd: closed.depositedUsd,
      realizedPnlUsd: closed.realizedPnlUsd,
      entryOverheadUsd: closed.entryOverheadUsd ?? null,
      withdrawnUsd: exitEvent.valueUsd,
      modeledCostsUsd: exitMeta.modeledCostsUsd ?? null,
      feesUsd: closed.cumulativeFeesClaimedUsd,
      rewardsUsd: closed.cumulativeRewardsClaimedUsd,
      sweepFeeUsd,
    });
    expect(finding.status).toBe("ok");
  });

  it("persists the direct close SOL leg outside the post-swap settlement jobs", async () => {
    const outcome = await runLiveExitScenario({
      attributed: true,
      exit: exitResult({
        withdrawnUsd: null,
        withdrawnXAtomic: "1000000000",
        withdrawnYAtomic: "5000000",
        tokenXMint: "So11111111111111111111111111111111111111112",
        tokenYMint: USDC_MINT,
        pendingFeeUsd: 0,
      }),
    });

    expect(outcome.position?.settlementCloseSolProceedsUsd).toBe(150);
    // Legacy mock without a direct-leg total: the v35 stamp mirrors into the
    // direct column so composition reads one value either way.
    expect(outcome.position?.settlementDirectLegProceedsUsd).toBe(150);
    expect(outcome.settlementJobs).toHaveLength(1);
    expect(outcome.settlementJobs[0]?.tokenMint).toBe(USDC_MINT);
  });

  it("uses authoritative adapter mints for settlement attribution when scan-pool mints disagree", async () => {
    // Field forensic 2026-12-13: settlement jobs were keyed from the SCAN pool
    // object while amounts were measured against the on-chain lbPair. R7:
    // stop dropping the settlement group on scan-vs-adapter disagreement —
    // attribute the job to the adapter's authoritative lbPair mint instead.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const outcome = await runLiveExitScenario({
        attributed: true,
        exit: exitResult({
          withdrawnUsd: 1000,
          withdrawnXAtomic: "1000000000",
          withdrawnYAtomic: "5000000",
          tokenXMint: "So11111111111111111111111111111111111111112",
          // Scan pool says USDC; the lbPair the adapter measured against
          // says otherwise for the positive Y leg.
          tokenYMint: "WrongMint111111111111111111111111111111111",
          pendingFeeUsd: 0,
        }),
      });

      expect(outcome.settlementJobs).toHaveLength(1);
      expect(outcome.settlementJobs[0]?.tokenMint).toBe(
        "WrongMint111111111111111111111111111111111",
      );
      const closed = outcome.closed[0]!;
      expect(closed.closedAt).not.toBeNull();
      // Ledger realized still booked at exit from the withdrawal basis.
      expect(closed.realizedPnlUsd).toBeCloseTo(0, 8);
      // The direct SOL leg is attributed from the adapter mint too.
      expect(outcome.position?.settlementCloseSolProceedsUsd).toBeCloseTo(150, 8);
      const rendered = warnSpy.mock.calls.map((call) => JSON.stringify(call)).join("\n");
      expect(rendered).toContain("[settlement-mint-mismatch]");
      expect(rendered).toContain("WrongMint111111111111111111111111111111111");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("fails closed to the ledger close when the adapter result carries no lbPair mints for a positive leg", async () => {
    // Absent adapter mints cannot prove agreement with the scan pool, so a
    // positive withdrawn leg must not be attributed by guessing the scan mint.
    const outcome = await runLiveExitScenario({
      attributed: true,
      exit: exitResult({
        withdrawnUsd: 1000,
        withdrawnXAtomic: "1000000000",
        withdrawnYAtomic: "5000000",
        pendingFeeUsd: 0,
      }),
    });

    expect(outcome.settlementJobs).toHaveLength(0);
    expect(outcome.closed[0]?.realizedPnlUsd).toBeCloseTo(0, 8);
  });

  it("records NULL realized when exit pricing is unresolved, but still closes with raw amounts", async () => {
    const outcome = await runLiveExitScenario({
      seed: (pos) => {
        pos.currentValueUsd = 950; // last mark before the unpriced close
      },
      exit: exitResult({
        withdrawnXAtomic: "1111",
        withdrawnYAtomic: "2222",
        pendingFeeXAtomic: "555",
        pendingFeeYAtomic: "0",
        // withdrawnUsd / pendingFeeUsd left null → unresolved pricing.
      }),
    });

    const closed = outcome.closed[0]!;
    expect(closed.closedAt).not.toBeNull(); // close still happened
    expect(closed.realizedPnlUsd).toBeNull(); // n/a, never the mark, never 0

    const exitEvent = outcome.events.find((e) => e.event === "EXIT")!;
    expect(exitEvent.valueUsd).toBeNull();
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const meta = JSON.parse(exitEvent.metadata ?? "{}") as {
      pricing?: string;
      lastMarkUsd?: number;
      raw?: JsonRecord;
    };
    expect(meta.pricing).toBe("unresolved");
    expect(meta.lastMarkUsd).toBeCloseTo(950, 8);
    expect(meta.raw?.withdrawnXAtomic).toBe("1111");
    expect(meta.raw?.pendingFeeXAtomic).toBe("555");
    // No fee credit when pricing is unresolved.
    expect(outcome.feeClaims.some((c) => c.txSignature?.startsWith("exit-sweep:"))).toBe(false);
  });

  it("flags the pool for reconcile when the on-chain close fails (no resurrection, no silent drop)", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const reconcileRequestedPools = new Set<string>();
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };
    const result = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const pos = makePosition({
          poolAddress: "pool1",
          positionId: "pos-1",
          positionPubKey: "pos-1",
          depositedUsd: 1000,
          currentValueUsd: 1000,
        });
        trackedPositions.set("pos-1", pos);
        yield* db.savePosition(pos);
        return yield* executeLive(
          {
            runnerSwapCostPct: 0,
            feeCaptureHarvestCostUsd: 0,
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            harvestGate: TEST_ZERO_HARVEST_GATE,
            adapter: makeLiveAdapter({
              exitPosition: () => Effect.fail(new Error("close tx failed")),
            }),
            strategy: liveStrategy,
            db,
            revenueConfigSvc: liveRevenueConfig,
            trackedPositions,
            entryPrep: liveEntryPrep,
            solPriceUsd: 150,
            entryStrategySpec: "spot" as const,
            reconcileRequestedPools,
          },
          {
            action: "EXIT",
            poolAddress: "pool1",
            confidence: 0.9,
            reasoning: "exit",
            positionId: "pos-1",
          },
          pool,
        );
      }),
      layer,
    );
    // The close failed → not executed, and the pool is flagged so the next
    // cycle's reconcile re-reads the wallet's real positions and drops the row
    // if it was half-closed on-chain (the phantom-row guard).
    expect(result.executed).toBe(false);
    expect(reconcileRequestedPools.has("pool1")).toBe(true);
  });

  // ── Deep E2E: attributed settlement composition against real DbLive ──────
  // Existing coverage splits the chain: pnl-accounting proves the attributed
  // EXIT persists jobs + the close SOL leg; program-autonomous-token proves
  // processSettlementJobs' composition math against a mock Db capturing
  // finalize arguments. Nothing drove ENTER → attributed EXIT → swap →
  // finalizeSettlementGroup into REAL rows. Chain identity (hand-computed):
  //   close SOL leg 0.48 SOL × $125 = $60 (stored, NOT a settlement output)
  //   meme leg swapped post-swap to 0.152 SOL × $125 = $19 outputUsd
  //   execution cost $20 pre-swap − $19 post-swap = $1 (cancels in finalize)
  //   realized = 60 + 19 + 0 fees − $3 overhead − 2×$0.25 tx − $100 basis
  //            = −$24.50 ; SOL twin = 75.5/125 − 100/100 = −0.396 SOL.
  const SETTLE_SOL_MINT = "So11111111111111111111111111111111111111112";
  const SETTLE_MEME_MINT = "AUNQGCVWy4kXuaYmrpx9qgNibc3Ze2fS5oPnUTQiDBEo";
  const SETTLE_ENTRY_SOL_PRICE = 100;
  const SETTLE_EXIT_SOL_PRICE = 125;
  const SETTLE_DEPOSIT_USD = 100;
  const SETTLE_OVERHEAD_USD = 3;
  const SETTLE_TX_COST_USD = 0.25;

  async function runAttributedSettlementScenario(
    mode:
      | "confirm"
      | "swap-fails"
      | "swap-rate-limited"
      | "unpriced-close-sol"
      | "confirm-priced"
      | "confirm-priced-swap-fails",
  ) {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    let nativeLamports = 2_000_000_000n;
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "FAUCAT",
      tokenX: SETTLE_SOL_MINT,
      tokenY: SETTLE_MEME_MINT,
      currentPrice: 100,
    };
    const adapter = makeLiveAdapter({
      enterPosition: (_pool: string, _lower: number, _upper: number, size: number) =>
        Effect.succeed({
          positionPubKey: "pos-1",
          txSignature: "tx-enter",
          depositMode: "single-sided-x" as const,
          amountXUsd: size,
          amountYUsd: 0,
          entryOverheadUsd: SETTLE_OVERHEAD_USD,
        }),
      exitPosition: () =>
        Effect.succeed(
          exitResult({
            // 0.48 SOL direct + 100 meme (6dp); withdrawal USD unpriced at
            // close (withdrawnUsd null) so ONLY the settlement finalize can
            // fill realized — the composition under test.
            withdrawnXAtomic: "480000000",
            withdrawnYAtomic: "100000000",
            tokenXMint: SETTLE_SOL_MINT,
            tokenYMint: SETTLE_MEME_MINT,
            // Priced modes book realized at the EXIT from the spot net
            // withdrawal (gross $80 − $3 overhead = $77 net): booked −$23,
            // which the confirmed sale later actualizes to −$24.50.
            withdrawnUsd: mode.startsWith("confirm-priced") ? 77 : null,
            grossWithdrawnUsd: 80,
            entryOverheadUsd: SETTLE_OVERHEAD_USD,
            pendingFeeUsd: null,
          }),
        ),
      getTokenPrices: () =>
        Effect.succeed({
          [SETTLE_SOL_MINT]: SETTLE_EXIT_SOL_PRICE,
          [SETTLE_MEME_MINT]: 0.2,
        }),
      getTokenBalance: () => Effect.succeed(1_000_000_000n),
      getTokenDecimals: () => Effect.succeed(6),
      getNativeSolBalance: () => Effect.sync(() => nativeLamports),
      quoteSwap: (request) =>
        mode === "swap-fails" || mode === "confirm-priced-swap-fails"
          ? // Production-shaped non-transient quote failure (4xx other than
            // 408/425/429) must terminalize.
            Effect.fail(new Error("Jupiter quote failed: 400"))
          : mode === "swap-rate-limited"
            ? // Production-shaped transient failure: the settlement stays
              // retryable inside its expiry window.
              Effect.fail(new Error("Jupiter quote failed: 429"))
            : Effect.succeed({
                request,
                outAmountAtomic: 152_000_000n,
                minimumOutAmountAtomic: 150_000_000n,
                priceImpactBps: 50,
                quotedAt: 1,
                route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
                rawQuote: {},
              }),
      prepareSwap: (quote) =>
        Effect.succeed({
          quote,
          transactionBase64: "prepared",
          transactionFormat: "versioned" as const,
          preparedAt: 1,
        }),
      simulateSwap: () =>
        Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null }),
      submitSwap: (_prepared, onBroadcast) =>
        Effect.gen(function* () {
          if (onBroadcast) yield* onBroadcast("settlement-tx");
          nativeLamports += 152_000_000n;
          return "settlement-tx";
        }),
    });
    return runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const deps = {
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_ZERO_HARVEST_GATE,
          adapter,
          strategy: liveStrategy,
          db,
          revenueConfigSvc: liveRevenueConfig,
          trackedPositions,
          entryPrep: liveEntryPrep,
          solPriceUsd: SETTLE_ENTRY_SOL_PRICE,
          entryStrategySpec: "spot" as const,
          cycleSolPriceUsd: SETTLE_ENTRY_SOL_PRICE,
          autonomous: {
            mode: "live" as const,
            walletAddress: "Wallet111",
            agentInstanceId: "agent-test",
            settlementMaxPendingMs: 600_000,
            settlementDustUsd: 0.1,
          },
        };
        const enter = yield* executeLive(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "single-sided SOL entry",
            positionSizeUsd: SETTLE_DEPOSIT_USD,
          },
          pool,
        );
        expect(enter.executed).toBe(true);
        deps.cycleSolPriceUsd = mode === "unpriced-close-sol" ? 0 : SETTLE_EXIT_SOL_PRICE;
        const exit = yield* executeLive(
          deps,
          { action: "EXIT", poolAddress: "pool1", confidence: 0.9, reasoning: "close" },
          pool,
        );
        expect(exit.executed).toBe(true);
        const afterExitPosition = yield* db.getPosition("pos-1");
        const jobsAfterExit = yield* db.listSettlementJobs("Wallet111", "agent-test");
        const processed = yield* processSettlementJobs({
          adapter,
          db,
          jobs: jobsAfterExit,
          mode: "live",
          now: Date.now() + 5_000,
          maxSwapSlippageBps: 50,
          liveCloseTxCostUsd: SETTLE_TX_COST_USD,
          solPriceUsd: SETTLE_EXIT_SOL_PRICE,
        });
        const closed = yield* db.getClosedPositions();
        const finalPosition = yield* db.getPosition("pos-1");
        const jobsFinal = yield* db.listSettlementJobs("Wallet111", "agent-test");
        const events = yield* db.getPositionEventsByPosition("pos-1");
        return {
          afterExitPosition,
          jobsAfterExit,
          processed,
          closed,
          finalPosition,
          jobsFinal,
          events,
        };
      }),
      layer,
    );
  }

  it("composes close SOL + post-swap proceeds into realized USD and SOL exactly once (DbLive)", async () => {
    const outcome = await runAttributedSettlementScenario("confirm");

    // After the attributed EXIT (before settlement): the direct SOL leg is
    // persisted on the row, realized is still NULL (unpriced withdrawal), and
    // exactly one pending meme-leg job exists — the SOL leg is NOT a job.
    expect(outcome.afterExitPosition?.settlementCloseSolProceedsUsd).toBeCloseTo(60, 8);
    expect(outcome.afterExitPosition?.realizedPnlUsd).toBeNull();
    expect(outcome.afterExitPosition?.realizedPnlSol).toBeNull();
    expect(outcome.afterExitPosition?.entryOverheadUsd).toBe(SETTLE_OVERHEAD_USD);
    expect(outcome.afterExitPosition?.entrySolPriceUsd).toBe(SETTLE_ENTRY_SOL_PRICE);
    expect(outcome.jobsAfterExit).toHaveLength(1);
    expect(outcome.jobsAfterExit[0]?.tokenMint).toBe(SETTLE_MEME_MINT);
    expect(outcome.jobsAfterExit[0]?.amountAtomic).toBe("100000000");

    // After swap + finalize: 60 + 19 − 3 overhead − 0.50 close tx − 100 = −24.50.
    expect(outcome.closed).toHaveLength(1);
    const closed = outcome.closed[0]!;
    expect(closed.realizedPnlUsd).toBeCloseTo(-24.5, 8);
    expect(closed.realizedPnlSol).toBeCloseTo(75.5 / 125 - 100 / 100, 8);
    expect(outcome.finalPosition?.settlementCloseSolProceedsUsd).toBeCloseTo(60, 8);
    const job = outcome.jobsFinal[0]!;
    expect(job.status).toBe("confirmed");
    expect(job.outputUsd).toBeCloseTo(19, 8);
    expect(job.executionCostUsd).toBeCloseTo(1, 8);
    expect(job.finalizedAt).not.toBeNull();
    expect(job.realizedPnlUsd).toBeCloseTo(-24.5, 8);
  });

  it("keeps realized NULL when the settlement swap fails — never a partial fill (DbLive)", async () => {
    const outcome = await runAttributedSettlementScenario("swap-fails");
    expect(outcome.afterExitPosition?.settlementCloseSolProceedsUsd).toBeCloseTo(60, 8);
    expect(outcome.closed).toHaveLength(1);
    // The close happened, but the group never confirmed: no partial realized.
    expect(outcome.closed[0]?.realizedPnlUsd).toBeNull();
    expect(outcome.closed[0]?.realizedPnlSol).toBeNull();
    const job = outcome.jobsFinal[0]!;
    expect(job.status).toBe("terminal");
    expect(job.finalizedAt).not.toBeNull();
    expect(job.outputUsd).toBeNull();
  });

  it("keeps a rate-limited settlement retryable instead of terminal (DbLive)", async () => {
    const outcome = await runAttributedSettlementScenario("swap-rate-limited");
    expect(outcome.afterExitPosition?.settlementCloseSolProceedsUsd).toBeCloseTo(60, 8);
    expect(outcome.closed).toHaveLength(1);
    // The sale never confirmed: no partial realized, but the job retries
    // within its expiry window rather than terminalizing on a 429.
    expect(outcome.closed[0]?.realizedPnlUsd).toBeNull();
    expect(outcome.closed[0]?.realizedPnlSol).toBeNull();
    const job = outcome.jobsFinal[0]!;
    expect(job.status).toBe("retryable");
    expect(job.finalizedAt).toBeNull();
    expect(job.nextRetryAt).not.toBeNull();
  });

  it("keeps realized NULL when the close SOL leg is unpriced, even though the swap confirms (DbLive)", async () => {
    const outcome = await runAttributedSettlementScenario("unpriced-close-sol");
    // Exit SOL price 0 → the direct leg cannot be valued at close: stored null.
    expect(outcome.afterExitPosition?.settlementCloseSolProceedsUsd).toBeNull();
    expect(outcome.jobsFinal[0]?.status).toBe("confirmed");
    expect(outcome.jobsFinal[0]?.outputUsd).toBeCloseTo(19, 8);
    // Both-legs-or-NULL: a confirmed swap must not fill from a partial group.
    expect(outcome.closed[0]?.realizedPnlUsd).toBeNull();
    expect(outcome.closed[0]?.realizedPnlSol).toBeNull();
    expect(outcome.finalPosition?.realizedPnlUsd).toBeNull();
  });

  /** EXIT/adjustment evidence + audit re-derivation for an actualized scenario. */
  function settlementActualizationEvidence(
    outcome: Awaited<ReturnType<typeof runAttributedSettlementScenario>>,
  ) {
    const closed = outcome.closed[0]!;
    const exitEvent = outcome.events.find((e) => e.event === "EXIT")!;
    const exitMetadata = JSON.parse(exitEvent.metadata ?? "{}");
    const derived = deriveRealizedUsd({
      positionId: closed.positionId,
      closedAt: closed.closedAt,
      positionPubKey: closed.positionPubKey,
      depositedUsd: closed.depositedUsd,
      realizedPnlUsd: closed.realizedPnlUsd,
      entryOverheadUsd: closed.entryOverheadUsd ?? null,
      withdrawnUsd: exitEvent.valueUsd,
      grossWithdrawnUsd: exitMetadata.grossWithdrawnUsd ?? null,
      modeledCostsUsd: exitMetadata.modeledCostsUsd ?? null,
      feesUsd: closed.cumulativeFeesClaimedUsd,
      rewardsUsd: closed.cumulativeRewardsClaimedUsd,
      sweepFeeUsd: 0,
    });
    const adjustment = outcome.events.find(
      (e) => e.event === "CLAIM" && JSON.parse(e.metadata ?? "{}").kind === "settlement_actualized",
    );
    return {
      closed,
      exitMetadata,
      derived,
      adjustment,
      adjustmentMetadata: JSON.parse(adjustment?.metadata ?? "{}"),
    };
  }

  it("actualizes a spot-booked realized from the confirmed sale proceeds (DbLive)", async () => {
    const outcome = await runAttributedSettlementScenario("confirm-priced");

    // Booked at the EXIT from spot pricing: $77 net + $0 fees − $100 − $0 costs.
    expect(outcome.afterExitPosition?.realizedPnlUsd).toBeCloseTo(-23, 8);

    // The confirmed sale reprices to −$24.50 (60 close SOL + 19 sale − 3
    // overhead − 0.50 close tx − 100); the booked figure is revised.
    const closed = outcome.closed[0]!;
    expect(closed.realizedPnlUsd).toBeCloseTo(-24.5, 8);
    expect(closed.realizedPnlSol).toBeCloseTo(75.5 / 125 - 100 / 100, 8);

    const evidence = settlementActualizationEvidence(outcome);
    // Residual modeled costs: 77 + 0 + 0 − 100 − (−24.5) = 1.5.
    expect(evidence.exitMetadata.modeledCostsUsd).toBeCloseTo(1.5, 8);
    expect(evidence.exitMetadata.realizedPnlUsd).toBeCloseTo(-24.5, 8);
    expect(evidence.exitMetadata.settlementActualized.from).toBeCloseTo(-23, 8);
    expect(evidence.exitMetadata.settlementActualized.to).toBeCloseTo(-24.5, 8);

    // The audit identity holds exactly on the revised row.
    expect(evidence.derived).toBeCloseTo(closed.realizedPnlUsd ?? Number.NaN, 8);

    // One adjustment event records from/to/delta and the job ids.
    expect(evidence.adjustment).toBeDefined();
    expect(evidence.adjustment?.valueUsd).toBeCloseTo(-1.5, 8);
    expect(evidence.adjustmentMetadata.fromUsd).toBeCloseTo(-23, 8);
    expect(evidence.adjustmentMetadata.toUsd).toBeCloseTo(-24.5, 8);
    expect(evidence.adjustmentMetadata.deltaUsd).toBeCloseTo(-1.5, 8);
    expect(evidence.adjustmentMetadata.jobIds).toEqual([outcome.jobsFinal[0]?.id]);

    // Settlement jobs carry the actualized figure too.
    expect(outcome.jobsFinal[0]?.realizedPnlUsd).toBeCloseTo(-24.5, 8);
  });

  it("keeps the spot-booked realized when the settlement swap never confirms (DbLive)", async () => {
    const outcome = await runAttributedSettlementScenario("confirm-priced-swap-fails");

    // Booked at the EXIT from spot pricing and never revised: the sale
    // never confirmed, so no actualization (and no adjustment event).
    expect(outcome.afterExitPosition?.realizedPnlUsd).toBeCloseTo(-23, 8);
    expect(outcome.closed[0]?.realizedPnlUsd).toBeCloseTo(-23, 8);
    expect(outcome.jobsFinal[0]?.status).toBe("terminal");
    expect(outcome.jobsFinal[0]?.finalizedAt).not.toBeNull();
    const exitEvent = outcome.events.find((e) => e.event === "EXIT")!;
    const exitMetadata = JSON.parse(exitEvent.metadata ?? "{}");
    expect(exitMetadata.modeledCostsUsd).toBeCloseTo(0, 8);
    expect(exitMetadata.realizedPnlUsd).toBeCloseTo(-23, 8);
    expect(exitMetadata.settlementActualized).toBeUndefined();
    expect(
      outcome.events.filter(
        (e) =>
          e.event === "CLAIM" && JSON.parse(e.metadata ?? "{}").kind === "settlement_actualized",
      ),
    ).toHaveLength(0);
  });

  async function runUsdcDirectLegScenario() {
    // CLAUDIA/USDC field shape (2026-12-14): direct USDC leg $6.72724 + rent
    // refund $1.2167 arrive as cash from the close tx (adapter direct-leg
    // total $7.94394, close-SOL component $0), the CLAUDIA leg sells via one
    // settlement job for $17.2547. The v35 SOL-only composition booked
    // −$8.99; the direct-leg composition actualizes to
    // 7.94394 + 17.2547 − 1.4522 overhead − $25 deposit = −$1.25356.
    const CLAUDIA_MINT = "CLAUDIAMint111111111111111111111111111111";
    const DIRECT_LEG_USD = 6.72724 + 1.2167;
    const JOB_OUTPUT_USD = 17.2547;
    const DEPOSIT_USD = 25;
    const OVERHEAD_USD = 1.4522;
    const SOL_PRICE = 100;
    const expectedUsd = DIRECT_LEG_USD + JOB_OUTPUT_USD - DEPOSIT_USD - OVERHEAD_USD;
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    let nativeLamports = 2_000_000_000n;
    const pool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "CLAUDIA",
      tokenYSymbol: "USDC",
      tokenX: CLAUDIA_MINT,
      tokenY: USDC_MINT,
      currentPrice: 100,
    };
    const adapter = makeLiveAdapter({
      enterPosition: (_pool: string, _lower: number, _upper: number, size: number) =>
        Effect.succeed({
          positionPubKey: "pos-1",
          txSignature: "tx-enter",
          depositMode: "two-sided" as const,
          amountXUsd: size / 2,
          amountYUsd: size / 2,
          entryOverheadUsd: OVERHEAD_USD,
        }),
      exitPosition: () =>
        Effect.succeed(
          exitResult({
            withdrawnXAtomic: "1411005892",
            withdrawnYAtomic: "6727240",
            tokenXMint: CLAUDIA_MINT,
            tokenYMint: USDC_MINT,
            withdrawnUsd: 17.5,
            grossWithdrawnUsd: 17.5 + OVERHEAD_USD,
            entryOverheadUsd: OVERHEAD_USD,
            directLegProceedsUsd: DIRECT_LEG_USD,
            pendingFeeUsd: 0,
          }),
        ),
      getTokenPrices: () =>
        Effect.succeed({
          [SETTLE_SOL_MINT]: SOL_PRICE,
          [CLAUDIA_MINT]: 0.0122,
          [USDC_MINT]: 1,
        }),
      getTokenBalance: () => Effect.succeed(2_000_000_000n),
      getTokenDecimals: () => Effect.succeed(6),
      getNativeSolBalance: () => Effect.sync(() => nativeLamports),
      quoteSwap: (request) =>
        Effect.succeed({
          request,
          outAmountAtomic: 172_547_000n,
          minimumOutAmountAtomic: 170_000_000n,
          priceImpactBps: 50,
          quotedAt: 1,
          route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
          rawQuote: {},
        }),
      prepareSwap: (quote) =>
        Effect.succeed({
          quote,
          transactionBase64: "prepared",
          transactionFormat: "versioned" as const,
          preparedAt: 1,
        }),
      simulateSwap: () =>
        Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null }),
      submitSwap: (_prepared, onBroadcast) =>
        Effect.gen(function* () {
          if (onBroadcast) yield* onBroadcast("settlement-tx");
          nativeLamports += 172_547_000n;
          return "settlement-tx";
        }),
    });
    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const deps = {
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,

          harvestGate: TEST_ZERO_HARVEST_GATE,
          adapter,
          strategy: liveStrategy,
          db,
          revenueConfigSvc: liveRevenueConfig,
          trackedPositions,
          entryPrep: liveEntryPrep,
          solPriceUsd: SOL_PRICE,
          entryStrategySpec: "spot" as const,
          cycleSolPriceUsd: SOL_PRICE,
          stablecoinMints: new Set([USDC_MINT]),
          autonomous: {
            mode: "live" as const,
            walletAddress: "Wallet111",
            agentInstanceId: "agent-test",
            settlementMaxPendingMs: 600_000,
            settlementDustUsd: 0.1,
          },
        };
        const enter = yield* executeLive(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "two-sided entry",
            positionSizeUsd: DEPOSIT_USD,
          },
          pool,
        );
        expect(enter.executed).toBe(true);
        const exit = yield* executeLive(
          deps,
          { action: "EXIT", poolAddress: "pool1", confidence: 0.9, reasoning: "close" },
          pool,
        );
        expect(exit.executed).toBe(true);
        const afterExitPosition = yield* db.getPosition("pos-1");
        const jobsAfterExit = yield* db.listSettlementJobs("Wallet111", "agent-test");
        yield* processSettlementJobs({
          adapter,
          db,
          jobs: jobsAfterExit,
          mode: "live",
          now: Date.now() + 5_000,
          maxSwapSlippageBps: 50,
          liveCloseTxCostUsd: 0,
          solPriceUsd: SOL_PRICE,
        });
        const closed = yield* db.getClosedPositions();
        const jobsFinal = yield* db.listSettlementJobs("Wallet111", "agent-test");
        const events = yield* db.getPositionEventsByPosition("pos-1");
        return { afterExitPosition, jobsAfterExit, closed, jobsFinal, events };
      }),
      layer,
    );
    const closedRow = outcome.closed[0]!;
    const exitEventRow = outcome.events.find((e) => e.event === "EXIT")!;
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const exitMetadataRow = JSON.parse(exitEventRow.metadata ?? "{}") as {
      modeledCostsUsd?: number;
      directLegProceedsUsd?: number;
    };
    const expectedResidualRow = 17.5 - DEPOSIT_USD - expectedUsd;
    const sweepFeeUsdRow = outcome.events
      .filter((e) => e.event === "CLAIM" && JSON.parse(e.metadata ?? "{}").kind === "exit_sweep")
      .reduce((sum, e) => sum + (e.feesUsd ?? 0), 0);
    const auditInputRow = {
      positionId: closedRow.positionId,
      closedAt: closedRow.closedAt,
      positionPubKey: closedRow.positionPubKey,
      depositedUsd: closedRow.depositedUsd,
      realizedPnlUsd: closedRow.realizedPnlUsd,
      entryOverheadUsd: closedRow.entryOverheadUsd ?? null,
      withdrawnUsd: exitEventRow.valueUsd,
      modeledCostsUsd: exitMetadataRow.modeledCostsUsd ?? null,
      feesUsd: closedRow.cumulativeFeesClaimedUsd,
      rewardsUsd: closedRow.cumulativeRewardsClaimedUsd,
      sweepFeeUsd: sweepFeeUsdRow,
    };
    return {
      ...outcome,
      expectedUsd,
      expectedResidual: expectedResidualRow,
      DIRECT_LEG_USD,
      JOB_OUTPUT_USD,
      DEPOSIT_USD,
      SOL_PRICE,
      CLAUDIA_MINT,
      exitMetadata: exitMetadataRow,
      findingStatus: auditRow(auditInputRow).status,
      derivedUsd: deriveRealizedUsd(auditInputRow),
    };
  }

  it("actualizes a USDC-pool close from the direct USDC + rent legs and the asset-leg sale (DbLive)", async () => {
    const outcome = await runUsdcDirectLegScenario();
    const {
      DIRECT_LEG_USD,
      JOB_OUTPUT_USD,
      expectedUsd,
      expectedResidual,
      DEPOSIT_USD,
      SOL_PRICE,
      CLAUDIA_MINT,
    } = outcome;

    // After the attributed EXIT: both direct stamps persist, the USDC leg is
    // direct cash (no job), and exactly one CLAUDIA job is pending. Booked
    // from spot pricing: $17.50 net − $25 = −$7.50.
    expect(outcome.afterExitPosition?.settlementDirectLegProceedsUsd).toBeCloseTo(
      DIRECT_LEG_USD,
      8,
    );
    expect(outcome.afterExitPosition?.settlementCloseSolProceedsUsd).toBe(0);
    expect(outcome.afterExitPosition?.realizedPnlUsd).toBeCloseTo(-7.5, 8);
    expect(outcome.jobsAfterExit).toHaveLength(1);
    expect(outcome.jobsAfterExit[0]?.tokenMint).toBe(CLAUDIA_MINT);

    // After sale + finalize: direct legs + job output − overhead − deposit.
    const closed = outcome.closed[0]!;
    expect(closed.realizedPnlUsd).toBeCloseTo(expectedUsd, 8);
    expect(closed.realizedPnlSol).toBeCloseTo(
      (expectedUsd + DEPOSIT_USD) / SOL_PRICE - DEPOSIT_USD / SOL_PRICE,
      8,
    );
    expect(outcome.jobsFinal[0]?.outputUsd).toBeCloseTo(JOB_OUTPUT_USD, 8);
    expect(outcome.jobsFinal[0]?.realizedPnlUsd).toBeCloseTo(expectedUsd, 8);

    // The EXIT event's modeled costs were rewritten to the (negative)
    // residual 17.5 + 0 + 0 − 25 − actual, flagged by the audit as ok.
    expect(outcome.exitMetadata.directLegProceedsUsd).toBeCloseTo(DIRECT_LEG_USD, 8);
    expect(outcome.exitMetadata.modeledCostsUsd).toBeCloseTo(expectedResidual, 8);
    expect(expectedResidual).toBeLessThan(-0.05);
    expect(outcome.findingStatus).toBe("ok");
    expect(outcome.derivedUsd).toBeCloseTo(expectedUsd, 8);
  });
});

// ─── Paper notional-fee accrual (A4) — pure function ─────────────────────────

describe("computePaperFeeAccrualUsd", () => {
  const base = {
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    fees24hUsd: 300 as number | null | undefined,
    tvlUsd: 100_000,
    depositedUsd: 800,
    activeBinId: 5000,
    lowerBinId: 4980,
    upperBinId: 5020,
    firstCycle: true,
    // P2: zero elapsed time must accrue zero (tick-0 free-credit fix), so
    // the positive accrual fixture carries one real scan interval elapsed.
    elapsedMs: 600_000,
    scanIntervalMs: 600_000,
  };

  it("accrues the exact proportional share for one in-range scan interval", () => {
    // share = min(800/100000, 1) = 0.008; inRange = 1; dt = 600000ms.
    // 300 × 0.008 × 1 × (600000/86400000) = 0.01666…
    expect(computePaperFeeAccrualUsd(base)).toBeCloseTo(300 * 0.008 * (600_000 / 86_400_000), 12);
  });

  it("accrues nothing when the active bin is out of range (binary gate)", () => {
    expect(computePaperFeeAccrualUsd({ ...base, activeBinId: 4000 })).toBe(0);
    expect(computePaperFeeAccrualUsd({ ...base, activeBinId: 6000 })).toBe(0);
  });

  it("accrues nothing for heuristic / dead pools (fees null, 0, NaN; zero TVL)", () => {
    expect(computePaperFeeAccrualUsd({ ...base, fees24hUsd: null })).toBe(0);
    expect(computePaperFeeAccrualUsd({ ...base, fees24hUsd: 0 })).toBe(0);
    expect(computePaperFeeAccrualUsd({ ...base, fees24hUsd: Number.NaN })).toBe(0);
    expect(computePaperFeeAccrualUsd({ ...base, tvlUsd: 0 })).toBe(0);
  });

  it("caps the elapsed window at 2× scan interval after the first cycle", () => {
    // 10 intervals of downtime → only 2 intervals of fees are booked.
    const capped = computePaperFeeAccrualUsd({
      ...base,
      firstCycle: false,
      elapsedMs: 10 * base.scanIntervalMs,
    });
    const twoIntervals = 300 * 0.008 * (1_200_000 / 86_400_000);
    expect(capped).toBeCloseTo(twoIntervals, 12);
    expect(capped).toBeLessThan((300 * 0.008 * (10 * 600_000)) / 86_400_000);
  });

  it("uses one scan interval on the first cycle regardless of elapsed", () => {
    const first = computePaperFeeAccrualUsd({ ...base, firstCycle: true, elapsedMs: 999_999_999 });
    expect(first).toBeCloseTo(computePaperFeeAccrualUsd(base), 12);
  });

  it("accrues zero on tick 0 / when elapsed time is non-positive (P2 free-credit fix)", () => {
    expect(computePaperFeeAccrualUsd({ ...base, firstCycle: true, elapsedMs: 0 })).toBe(0);
    expect(computePaperFeeAccrualUsd({ ...base, firstCycle: false, elapsedMs: 0 })).toBe(0);
    expect(computePaperFeeAccrualUsd({ ...base, firstCycle: true, elapsedMs: -5 })).toBe(0);
  });

  it("accrues more per dollar for a narrow range than a wide one (same size, pool, cycle)", () => {
    // The staging incident: two $10 legs (tight + wide) on one pool booked
    // identical fees. Concentration must separate them.
    const narrow = computePaperFeeAccrualUsd({
      ...base,
      depositedUsd: 10,
      rangeHalfWidthBins: 5,
      binStep: 20,
    });
    const wide = computePaperFeeAccrualUsd({
      ...base,
      depositedUsd: 10,
      rangeHalfWidthBins: 50,
      binStep: 20,
    });
    expect(narrow).toBeGreaterThan(wide);
    expect(wide).toBeGreaterThan(0);
  });

  it("accrues gross fees: costs debit once at close, never netted per cycle", () => {
    // Per-cycle netting let floored costs disappear; the close-time model
    // (paperCloseCostsUsd) prices the full load instead. Accrual stays gross.
    const gross = computePaperFeeAccrualUsd({ ...base });
    expect(gross).toBeGreaterThan(0);
    expect(gross).toBeCloseTo(300 * 0.008 * (600_000 / 86_400_000), 12);
  });

  // ─── #324 measured-share accrual ──────────────────────────────────────────

  it("measured tier: position = half the active bin accrues half the window's fees", () => {
    // Single-bin range: positionPerBin = 100/1 = 100; active bin holds $100
    // of pool reserves → share = 100/(100+100) = 0.5.
    // Accrual = 300 × 0.5 × (600000/86400000) = 1.041666…
    const detail = computePaperFeeAccrualDetailed({
      ...base,
      depositedUsd: 100,
      lowerBinId: 5000,
      upperBinId: 5000,
      valuedBins: [{ binId: 5000, usd: 100 }],
    });
    expect(detail.resolution?.source).toBe("measured");
    expect(detail.resolution?.share).toBeCloseTo(0.5, 12);
    expect(detail.accrualUsd).toBeCloseTo(300 * 0.5 * (600_000 / 86_400_000), 12);
  });

  it("measured tier: tiny position in deep bins accrues a small share (not concentration-inflated)", () => {
    // $10 over 41 bins (4980..5020) → 10/41 ≈ $0.2439/bin vs $10,000 active bin.
    // share = 0.2439/(0.2439+10000) ≈ 2.44e-5 — vs the legacy uncapped path
    // (span = 2×20×20×1e-4 = 0.08 → conc 25 → share 10/100000×25 = 0.0025) the
    // measured accrual is ~100× smaller: that gap IS the #324 overstatement.
    const measured = computePaperFeeAccrualDetailed({
      ...base,
      depositedUsd: 10,
      rangeHalfWidthBins: 20,
      binStep: 20,
      valuedBins: [{ binId: 5000, usd: 10_000 }],
    });
    const legacy = computePaperFeeAccrualUsd({
      ...base,
      depositedUsd: 10,
      rangeHalfWidthBins: 20,
      binStep: 20,
    });
    expect(measured.resolution?.source).toBe("measured");
    expect(measured.accrualUsd).toBeCloseTo(
      300 * (10 / 41 / (10 / 41 + 10_000)) * (600_000 / 86_400_000),
      12,
    );
    expect(legacy / measured.accrualUsd).toBeGreaterThan(50);
  });

  it("stable-capped tier: stable base × concentration capped at 5", () => {
    // $1000 in $1M TVL, half-width 5 @ binStep 40: uncapped conc = 2/(2×5×40×1e-4)
    // = 50 → capped share = 0.001 × 5 = 0.005. Base = stable 120 (not 300).
    // Accrual = 120 × 0.005 × (600000/86400000) = 0.0041666…
    const detail = computePaperFeeAccrualDetailed({
      ...base,
      tvlUsd: 1_000_000,
      depositedUsd: 1000,
      rangeHalfWidthBins: 5,
      binStep: 40,
      stableDailyFeesUsd: 120,
      valuedBins: null,
    });
    expect(detail.resolution?.source).toBe("stable-capped");
    expect(detail.resolution?.share).toBeCloseTo(0.005, 12);
    expect(detail.resolution?.baseFeesUsd).toBe(120);
    expect(detail.accrualUsd).toBeCloseTo(120 * 0.005 * (600_000 / 86_400_000), 12);
  });

  it("legacy tier unchanged when valued bins and stable fees are both unavailable", () => {
    // Same inputs as the stable-capped case minus the stable base: uncapped
    // conc 50 → share 0.05 on trailing-24h 300 → 300×0.05×(600000/86400000).
    const detail = computePaperFeeAccrualDetailed({
      ...base,
      tvlUsd: 1_000_000,
      depositedUsd: 1000,
      rangeHalfWidthBins: 5,
      binStep: 40,
      valuedBins: null,
    });
    expect(detail.resolution?.source).toBe("legacy");
    expect(detail.accrualUsd).toBeCloseTo(300 * 0.05 * (600_000 / 86_400_000), 12);
  });

  it("zero valued bins falls back (empty array never measures)", () => {
    const detail = computePaperFeeAccrualDetailed({
      ...base,
      depositedUsd: 100,
      lowerBinId: 5000,
      upperBinId: 5000,
      valuedBins: [],
      stableDailyFeesUsd: 120,
    });
    expect(detail.resolution?.source).toBe("stable-capped");
  });
});
