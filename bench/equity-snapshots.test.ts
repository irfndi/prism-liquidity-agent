/**
 * F6 — append-only per-cycle equity snapshots.
 *
 * Failure modes enumerated before the code:
 *  - the writer blocks or fails a cycle when the DB write fails;
 *  - a live wallet that has never been read records a fabricated equity;
 *  - the SOL/USDC/token split is guessed instead of read from the same
 *    coherent wallet snapshot;
 *  - the per-cycle row is updated in place instead of appended;
 *  - migration v73 does not round-trip (row lost on reopen, version not
 *    recorded, table recreated);
 *  - retention prunes open-window rows or keeps stale ones.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { createDatabase } from "../engine/db.js";
import { createEquitySnapshotStore } from "../engine/db/equity-snapshots.js";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import { recordCycleEquitySnapshot } from "../engine/cycle/equity-snapshot-stage.js";
import type { EquitySnapshotRow } from "../engine/contracts/db-equity.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import { asOwner } from "./helpers.js";

function runDb<T>(effect: Effect.Effect<T, Error, DbService>): T {
  const layer = DbLive(":memory:");
  // SAFETY: DbLive's layer error channel is never; the test owns the DB handle.
  return Effect.runSync(Effect.provide(effect, layer) as Effect.Effect<T, Error, never>);
}

function sampleRow(overrides: Partial<EquitySnapshotRow> = {}): EquitySnapshotRow {
  return {
    timestamp: 1_700_000_000_000,
    cycleId: "cycle-1",
    paperTrading: false,
    walletBalanceUsd: 1000,
    walletSolUsd: 600,
    walletUsdcUsd: 350,
    walletTokenUsd: 50,
    solPriceUsd: 150,
    openPositionsMarkUsd: 500,
    totalEquityUsd: 1500,
    equitySol: 10,
    cumulativeRealizedPnlUsd: 42.5,
    measured: true,
    ...overrides,
  };
}

describe("equity snapshot store", () => {
  it("appends rows instead of upserting a per-cycle key", () => {
    runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const save = db.saveEquitySnapshot;
        const list = db.getEquitySnapshots;
        if (save === undefined || list === undefined) throw new Error("equity API missing");
        yield* save(sampleRow({ timestamp: 1000 }));
        yield* save(sampleRow({ timestamp: 2000, cycleId: "cycle-2" }));
        const rows = yield* list(0, 3000);
        expect(rows.map((row) => row.cycleId)).toEqual(["cycle-1", "cycle-2"]);
      }),
    );
  });

  it("round-trips every measured field and keeps NULL unknown", () => {
    runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const save = db.saveEquitySnapshot;
        const latest = db.getLatestEquitySnapshot;
        if (save === undefined || latest === undefined) throw new Error("equity API missing");
        yield* save(sampleRow());
        yield* save(
          sampleRow({
            timestamp: 1_700_000_100_000,
            cycleId: "cycle-unmeasured",
            walletSolUsd: null,
            walletUsdcUsd: null,
            walletTokenUsd: null,
            totalEquityUsd: null,
            equitySol: null,
            cumulativeRealizedPnlUsd: null,
            measured: false,
          }),
        );
        const row = yield* latest();
        expect(row).not.toBeNull();
        expect(row?.cycleId).toBe("cycle-unmeasured");
        expect(row?.walletSolUsd).toBeNull();
        expect(row?.totalEquityUsd).toBeNull();
        expect(row?.measured).toBe(false);
        const history = db.getEquitySnapshots;
        if (history === undefined) throw new Error("equity read API missing");
        const rows = yield* history(0, 2_000_000_000_000);
        expect(rows).toHaveLength(2);
        expect(rows[0]?.walletSolUsd).toBe(600);
      }),
    );
  });

  it("prunes only rows older than the cutoff", () => {
    runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const save = db.saveEquitySnapshot;
        const prune = db.pruneEquitySnapshots;
        const list = db.getEquitySnapshots;
        if (save === undefined || prune === undefined || list === undefined) {
          throw new Error("equity API missing");
        }
        yield* save(sampleRow({ timestamp: 1000 }));
        yield* save(sampleRow({ timestamp: 2000, cycleId: "cycle-2" }));
        const deleted = yield* prune(1500);
        expect(deleted).toBe(1);
        const remaining = yield* list(0, 10_000);
        expect(remaining.map((row) => row.cycleId)).toEqual(["cycle-2"]);
      }),
    );
  });
});

describe("equity snapshot migration v73", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("creates the table/index and round-trips a row across reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-equity-migration-"));
    dirs.push(dir);
    const dbPath = join(dir, "prism.db");

    const first = createDatabase(dbPath);
    // SAFETY: PRAGMA table_info returns one row per column with a name field.
    const columns = (
      first.query("PRAGMA table_info(equity_snapshots)").all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(columns).toEqual(
      expect.arrayContaining([
        "timestamp",
        "cycle_id",
        "paper_trading",
        "wallet_balance_usd",
        "wallet_sol_usd",
        "wallet_usdc_usd",
        "wallet_token_usd",
        "sol_price_usd",
        "open_positions_mark_usd",
        "total_equity_usd",
        "equity_sol",
        "cumulative_realized_pnl_usd",
        "measured",
      ]),
    );
    // SAFETY: sqlite_master returns one row per index with a name column.
    const indexes = (
      first
        .query("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE ?")
        .all("idx_equity_snapshots%") as Array<{ name: string }>
    ).map((row) => row.name);
    expect(indexes).toContain("idx_equity_snapshots_timestamp");
    // SAFETY: the COUNT(*) aggregate always returns one row with an n column.
    const migrationRows = first
      .query("SELECT COUNT(*) AS n FROM _migrations WHERE version = 73")
      .get() as { n: number };
    expect(Number(migrationRows.n)).toBe(1);
    // SAFETY: PRAGMA user_version returns one row with an integer column.
    const userVersion = first.query("PRAGMA user_version").get() as { user_version: number };
    expect(Number(userVersion.user_version)).toBeGreaterThanOrEqual(73);

    const store = createEquitySnapshotStore(first);
    Effect.runSync(store.saveEquitySnapshot?.(sampleRow()) ?? Effect.void);
    first.close();

    const reopened = createDatabase(dbPath);
    const reopenedStore = createEquitySnapshotStore(reopened);
    const row = Effect.runSync(reopenedStore.getLatestEquitySnapshot?.() ?? Effect.succeed(null));
    expect(row?.cycleId).toBe("cycle-1");
    expect(row?.walletUsdcUsd).toBe(350);
    // SAFETY: the COUNT(*) aggregate always returns one row with an n column.
    const reopenedMigrationRows = reopened
      .query("SELECT COUNT(*) AS n FROM _migrations WHERE version = 73")
      .get() as { n: number };
    expect(Number(reopenedMigrationRows.n)).toBe(1);
    reopened.close();
  });
});

function stageRuntime(db: DbApi): LiveProgramRuntime {
  return asOwner<LiveProgramRuntime>({
    config: { paperTrading: true, solPriceUsd: 150 },
    db,
    trackedPositions: new Map([
      ["p1", asOwner<{ currentValueUsd: number }>({ currentValueUsd: 250 })],
      ["p2", asOwner<{ currentValueUsd: number }>({ currentValueUsd: 125.5 })],
    ]),
    lastWalletBalanceUsd: 1000,
    cycleWalletValuationMeasured: true,
    cycleWalletSolUsd: 500,
    cycleWalletUsdcUsd: 400,
    cycleWalletTokenUsd: 100,
    liveCycleSolPriceUsd: 150,
    walletEverReadSuccessfully: true,
  });
}

describe("cycle equity snapshot writer", () => {
  it("records the paper projection and cumulative realized PnL", () => {
    const saved: EquitySnapshotRow[] = [];
    const db = asOwner<DbApi>({
      saveEquitySnapshot: (row: EquitySnapshotRow) =>
        Effect.sync(() => {
          saved.push(row);
        }),
      getRealizedPnlTotal: () => Effect.succeed(42.25),
    });
    Effect.runSync(recordCycleEquitySnapshot(stageRuntime(db), "cycle-42"));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      cycleId: "cycle-42",
      paperTrading: true,
      walletBalanceUsd: 1000,
      walletSolUsd: null,
      walletUsdcUsd: null,
      walletTokenUsd: null,
      solPriceUsd: 150,
      openPositionsMarkUsd: 375.5,
      totalEquityUsd: 1375.5,
      cumulativeRealizedPnlUsd: 42.25,
      measured: true,
    });
    expect(saved[0]?.equitySol).toBeCloseTo(1375.5 / 150, 10);
  });

  it("records the measured live split and keeps unknown figures NULL", () => {
    const saved: EquitySnapshotRow[] = [];
    const db = asOwner<DbApi>({
      saveEquitySnapshot: (row: EquitySnapshotRow) =>
        Effect.sync(() => {
          saved.push(row);
        }),
      getRealizedPnlTotal: () => Effect.fail(new Error("ledger unavailable")),
    });
    const rt = stageRuntime(db);
    rt.config = asOwner<LiveProgramRuntime["config"]>({
      paperTrading: false,
      solPriceUsd: 999,
    });
    rt.cycleWalletValuationMeasured = true;
    rt.cycleWalletSolUsd = 700;
    rt.cycleWalletUsdcUsd = 200;
    rt.cycleWalletTokenUsd = 100;
    rt.liveCycleSolPriceUsd = 140;
    Effect.runSync(recordCycleEquitySnapshot(rt, "cycle-live"));
    expect(saved[0]).toMatchObject({
      paperTrading: false,
      walletSolUsd: 700,
      walletUsdcUsd: 200,
      walletTokenUsd: 100,
      solPriceUsd: 140,
      cumulativeRealizedPnlUsd: null,
      measured: true,
    });
  });

  it("never fabricates equity before the first live wallet read", () => {
    const saved: EquitySnapshotRow[] = [];
    const db = asOwner<DbApi>({
      saveEquitySnapshot: (row: EquitySnapshotRow) =>
        Effect.sync(() => {
          saved.push(row);
        }),
      getRealizedPnlTotal: () => Effect.succeed(0),
    });
    const rt = stageRuntime(db);
    rt.config = asOwner<LiveProgramRuntime["config"]>({ paperTrading: false, solPriceUsd: 999 });
    rt.walletEverReadSuccessfully = false;
    rt.cycleWalletValuationMeasured = false;
    Effect.runSync(recordCycleEquitySnapshot(rt, "cycle-cold"));
    expect(saved[0]).toMatchObject({
      walletBalanceUsd: null,
      totalEquityUsd: null,
      equitySol: null,
      measured: false,
    });
  });

  it("fails open when the snapshot write fails", () => {
    const db = asOwner<DbApi>({
      saveEquitySnapshot: () => Effect.fail(new Error("disk full")),
      getRealizedPnlTotal: () => Effect.succeed(1),
    });
    // runSync would throw if the writer leaked the failure; it must not.
    expect(() =>
      Effect.runSync(recordCycleEquitySnapshot(stageRuntime(db), "cycle-failing")),
    ).not.toThrow();
  });

  it("skips silently when the DB surface has no equity writer", () => {
    const db = asOwner<DbApi>({});
    expect(() =>
      Effect.runSync(recordCycleEquitySnapshot(stageRuntime(db), "cycle-nodbsupport")),
    ).not.toThrow();
  });
});
