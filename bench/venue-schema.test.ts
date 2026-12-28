import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createDatabase } from "../engine/db.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { PoolSnapshot } from "../engine/types.js";
import { makePosition } from "./helpers.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";

function makeSnapshot(overrides: Partial<PoolSnapshot>): PoolSnapshot {
  return {
    poolAddress: "PoolSnapshot1111111111111111111111111111111",
    timestamp: 1_700_000_000_000,
    activeBinId: 10,
    tvlUsd: 100_000,
    volume24hUsd: 50_000,
    fees24hUsd: 500,
    apr: 100,
    currentPrice: 1,
    binStep: 20,
    tokenXSymbol: "X",
    tokenYSymbol: "Y",
    binArray: { lowerBinId: 0, upperBinId: 20, bins: [], activeBinId: 10 },
    ...overrides,
  };
}

function run<T, R>(effect: Effect.Effect<T, Error, R>, layer: Layer.Layer<R, never, never>): T {
  return Effect.runSync(Effect.provide(effect, layer));
}

const VENUE_POSITION_COLUMNS = [
  "venue",
  "position_kind",
  "nft_mint",
  "nft_token_account",
  "lp_mint",
  "lower_tick",
  "upper_tick",
  "tick_spacing",
  "liquidity_atomic",
  "locked_liquidity_atomic",
  "exit_blocked_reason",
] as const;

function columnNames(db: Database, table: string): string[] {
  // SAFETY: PRAGMA table_info returns one row per column with a string name field.
  return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

function expectVenueColumns(db: Database): void {
  expect(columnNames(db, "positions")).toEqual(expect.arrayContaining([...VENUE_POSITION_COLUMNS]));
  expect(columnNames(db, "pool_snapshots")).toContain("venue");
}

describe("venue-neutral position/pool schema (migration v42)", () => {
  it("fresh database has the v42 columns and records migrations through the latest version", () => {
    const db = createDatabase(":memory:");
    try {
      expectVenueColumns(db);
      expect(db.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
        version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      expect(db.query("SELECT name FROM _migrations WHERE version = 42").get()).toEqual({
        name: "venue_neutral_position_pool_schema",
      });
    } finally {
      db.close();
    }
  });

  it("upgrades a v40 positions/pool_snapshots schema and backfills venue to 'meteora-dlmm'", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-venue-v42-"));
    const dbPath = join(dir, "prism.db");
    try {
      const old = new Database(dbPath);
      old.exec(`
        CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO _migrations VALUES (40, 'position_entry_distribution_and_redistribution_anchor', 1);
        CREATE TABLE positions (
          position_id TEXT PRIMARY KEY,
          pool_address TEXT NOT NULL
        );
        INSERT INTO positions (position_id, pool_address)
        VALUES ('legacy-position', 'LegacyPool111111111111111111111111111111111');
        CREATE TABLE pool_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pool_address TEXT NOT NULL,
          timestamp INTEGER NOT NULL
        );
        INSERT INTO pool_snapshots (pool_address, timestamp)
        VALUES ('LegacyPool111111111111111111111111111111111', 1);
      `);
      old.close();

      const db = createDatabase(dbPath);
      try {
        expectVenueColumns(db);
        expect(db.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
          version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
        });
        expect(
          db.query("SELECT venue FROM positions WHERE position_id = 'legacy-position'").get(),
        ).toEqual({ venue: "meteora-dlmm" });
        expect(
          db
            .query(
              "SELECT venue FROM pool_snapshots WHERE pool_address = 'LegacyPool111111111111111111111111111111111'",
            )
            .get(),
        ).toEqual({ venue: "meteora-dlmm" });
      } finally {
        db.close();
      }

      const reopened = createDatabase(dbPath);
      try {
        expect(reopened.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
          version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
        });
        expect(
          reopened.query("SELECT venue FROM positions WHERE position_id = 'legacy-position'").get(),
        ).toEqual({ venue: "meteora-dlmm" });
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips a non-DLMM venue and descriptor fields through get/getAll/closed history", () => {
    const layer = DbLive(":memory:");
    const position: PositionRecord = {
      ...makePosition({
        positionId: "orca-position-1",
        poolAddress: "OrcaPool1111111111111111111111111111111111",
        positionPubKey: "OrcaPositionPubkey111111111111111111111111",
      }),
      venue: "orca-whirlpool",
      positionKind: "position-nft",
      nftMint: "NftMint111111111111111111111111111111111111",
      nftTokenAccount: "NftTokenAccount1111111111111111111111111111",
      lpMint: "LpMint11111111111111111111111111111111111111",
      lowerTick: -42_000,
      upperTick: 42_000,
      tickSpacing: 64,
      liquidityAtomic: "123456789012345678901234567890",
      lockedLiquidityAtomic: "5000000000000000000",
      exitBlockedReason: "vesting-locked",
    };

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(position);

        const fetched: PositionRecord | null = yield* db.getPosition(position.positionId);
        expect(fetched).not.toBeNull();
        expect(fetched!.venue).toBe("orca-whirlpool");
        expect(fetched!.positionKind).toBe("position-nft");
        expect(fetched!.nftMint).toBe("NftMint111111111111111111111111111111111111");
        expect(fetched!.nftTokenAccount).toBe("NftTokenAccount1111111111111111111111111111");
        expect(fetched!.lpMint).toBe("LpMint11111111111111111111111111111111111111");
        expect(fetched!.lowerTick).toBe(-42_000);
        expect(fetched!.upperTick).toBe(42_000);
        expect(fetched!.tickSpacing).toBe(64);
        expect(fetched!.liquidityAtomic).toBe("123456789012345678901234567890");
        expect(fetched!.lockedLiquidityAtomic).toBe("5000000000000000000");
        expect(fetched!.exitBlockedReason).toBe("vesting-locked");

        const all: ReadonlyArray<PositionRecord> = yield* db.getAllPositions();
        expect(all).toHaveLength(1);
        expect(all[0]!.venue).toBe("orca-whirlpool");
        expect(all[0]!.liquidityAtomic).toBe("123456789012345678901234567890");

        yield* db.closePosition(position.positionId, 12.5, null);
        const closed: ReadonlyArray<PositionRecord> = yield* db.getClosedPositions();
        expect(closed).toHaveLength(1);
        expect(closed[0]!.venue).toBe("orca-whirlpool");
        expect(closed[0]!.positionKind).toBe("position-nft");
        expect(closed[0]!.lowerTick).toBe(-42_000);
        expect(closed[0]!.upperTick).toBe(42_000);
        expect(closed[0]!.tickSpacing).toBe(64);
        expect(closed[0]!.exitBlockedReason).toBe("vesting-locked");
      }),
      layer,
    );
  });

  it("round-trips snapshot venue and defaults omitted snapshot venue to DLMM", () => {
    const layer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const custom = makeSnapshot({
          poolAddress: "PoolSnapshotCustom1111111111111111111111",
          venue: "meteora-damm-v2",
          timestamp: 1_700_000_001_000,
        });
        const legacy = makeSnapshot({
          poolAddress: "PoolSnapshotLegacy1111111111111111111111",
          venue: undefined,
          timestamp: 1_700_000_002_000,
        });
        yield* db.saveSnapshot(custom);
        yield* db.saveSnapshot(legacy);
        const customRows = yield* db.getSnapshots(custom.poolAddress, 0, 2_000_000_000_000);
        expect(customRows).toHaveLength(1);
        expect(customRows[0]?.venue).toBe("meteora-damm-v2");
        const legacyRows = yield* db.getSnapshots(legacy.poolAddress, 0, 2_000_000_000_000);
        expect(legacyRows).toHaveLength(1);
        expect(legacyRows[0]?.venue).toBe("meteora-dlmm");
      }),
      layer,
    );
  });

  it("saves an undefined venue as 'meteora-dlmm' and nulls legacy descriptor fields", () => {
    const layer = DbLive(":memory:");
    const position: PositionRecord = {
      ...makePosition({
        positionId: "paper-default-venue",
        poolAddress: "DefaultVenuePool1111111111111111111111111111",
      }),
      venue: undefined,
    };

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(position);
        const fetched: PositionRecord | null = yield* db.getPosition(position.positionId);
        expect(fetched).not.toBeNull();
        expect(fetched!.venue).toBe("meteora-dlmm");
        expect(fetched!.positionKind).toBeNull();
        expect(fetched!.nftMint).toBeNull();
        expect(fetched!.nftTokenAccount).toBeNull();
        expect(fetched!.lpMint).toBeNull();
        expect(fetched!.lowerTick).toBeNull();
        expect(fetched!.upperTick).toBeNull();
        expect(fetched!.tickSpacing).toBeNull();
        expect(fetched!.liquidityAtomic).toBeNull();
        expect(fetched!.lockedLiquidityAtomic).toBeNull();
        expect(fetched!.exitBlockedReason).toBeNull();
      }),
      layer,
    );
  });
});

const CHAIN_IDENTITY_TABLES = [
  "positions",
  "pool_snapshots",
  "raydium_pool_snapshots",
  "raydium_paper_positions",
  "orca_paper_positions",
  "dlmm_pro_paper_positions",
] as const;

describe("venue and chain identity columns (migration v63)", () => {
  it("adds venue and chain_id to every position/venue table on a fresh database", () => {
    const db = createDatabase(":memory:");
    try {
      for (const table of CHAIN_IDENTITY_TABLES) {
        expect(columnNames(db, table)).toContain("venue");
        expect(columnNames(db, table)).toContain("chain_id");
      }
      expect(db.query("SELECT name FROM _migrations WHERE version = 63").get()).toEqual({
        name: "venue_chain_identity",
      });
    } finally {
      db.close();
    }
  });

  it("backfills legacy rows to meteora-dlmm/solana while preserving recorded venues", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-venue-v63-"));
    const dbPath = join(dir, "prism.db");
    try {
      const old = new Database(dbPath);
      old.exec(`
        CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO _migrations VALUES (62, 'positions_entry_mcap_usd', 1);
        CREATE TABLE positions (
          position_id TEXT PRIMARY KEY,
          pool_address TEXT NOT NULL,
          venue TEXT
        );
        INSERT INTO positions (position_id, pool_address, venue)
        VALUES ('legacy-leg', 'LegacyPool111111111111111111111111111111111', NULL);
        INSERT INTO positions (position_id, pool_address, venue)
        VALUES ('legacy-orca', 'OrcaPool1111111111111111111111111111111111', 'orca-whirlpool');
        CREATE TABLE pool_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pool_address TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          venue TEXT
        );
        INSERT INTO pool_snapshots (pool_address, timestamp, venue)
        VALUES ('LegacyPool111111111111111111111111111111111', 1, NULL);
        CREATE TABLE raydium_pool_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pool_address TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          venue TEXT NOT NULL
        );
        CREATE TABLE raydium_paper_positions (
          position_id TEXT PRIMARY KEY,
          venue TEXT NOT NULL
        );
        INSERT INTO raydium_paper_positions (position_id, venue)
        VALUES ('paper-ray', 'raydium-clmm');
        CREATE TABLE orca_paper_positions (
          position_id TEXT PRIMARY KEY,
          venue TEXT NOT NULL
        );
        CREATE TABLE dlmm_pro_paper_positions (
          position_id TEXT PRIMARY KEY,
          venue TEXT NOT NULL
        );
      `);
      old.close();

      const db = createDatabase(dbPath);
      try {
        for (const table of CHAIN_IDENTITY_TABLES) {
          expect(columnNames(db, table)).toContain("venue");
          expect(columnNames(db, table)).toContain("chain_id");
        }
        expect(
          db.query("SELECT venue, chain_id FROM positions WHERE position_id = 'legacy-leg'").get(),
        ).toEqual({ venue: "meteora-dlmm", chain_id: "solana" });
        expect(
          db.query("SELECT venue, chain_id FROM positions WHERE position_id = 'legacy-orca'").get(),
        ).toEqual({ venue: "orca-whirlpool", chain_id: "solana" });
        expect(
          db
            .query(
              "SELECT venue, chain_id FROM pool_snapshots WHERE pool_address = 'LegacyPool111111111111111111111111111111111'",
            )
            .get(),
        ).toEqual({ venue: "meteora-dlmm", chain_id: "solana" });
        expect(
          db
            .query(
              "SELECT venue, chain_id FROM raydium_paper_positions WHERE position_id = 'paper-ray'",
            )
            .get(),
        ).toEqual({ venue: "raydium-clmm", chain_id: "solana" });
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
