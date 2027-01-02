// oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- the prepared-statement cache bound test drives a minimal fake connection through the real cache helper, so the stand-in is cast to the driver type at that one boundary.
/**
 * Zero-migration memory & SQLite hygiene guardrails for the ledger and replay
 * harness. Failure modes enumerated BEFORE implementation:
 *
 * 1. Prepared-statement cache growth: hot SQL is prepared once and reused, but
 *    interpolated SQL (table names, PRAGMAs, replay column sets) must not let
 *    the per-connection cache grow without bound — the least-recently-used
 *    entry is evicted past the cap and re-prepared on a later call.
 * 2. Snapshot reads materialize an extra driver row array: getSnapshots /
 *    getLightSnapshots / getSnapshotSeries stream rows one at a time and still
 *    return the same ordered, decoded values.
 * 3. Replay seed dumps hold raw rows alongside the encoded copy and restore
 *    recompiles one insert per row: dumpSeed streams and is deterministic,
 *    restoreSeed reuses one prepared insert per column set, and the metadata
 *    cache copy streams source rows straight into the target.
 * 4. WAL sidecar growth: lifecycle maintenance trims a large WAL down to zero
 *    instead of leaving the checkpointed file at its accumulated size.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase, runDbLifecycleMaintenance } from "../engine/db.js";
import { queryOne } from "../engine/db/context.js";
import { createSnapshotStore, insertPoolSnapshot } from "../engine/db/snapshots.js";
import { dumpSeed, restoreSeed, seedMetadataCache } from "../engine/replay/seed.js";
import type { PoolSnapshot } from "../engine/types.js";

const POOL = "PoolMemoryHygiene1111111111111111111111111111";
const T0 = 1_800_000_000_000;

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-memory-hygiene-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSnapshot(i: number): PoolSnapshot {
  return {
    poolAddress: POOL,
    timestamp: T0 + i * 1_000,
    activeBinId: 4,
    tvlUsd: 50_000,
    volume24hUsd: 100_000,
    fees24hUsd: 150,
    apr: 60,
    currentPrice: 100,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: {
      lowerBinId: 0,
      upperBinId: 7,
      activeBinId: 4,
      binStep: 10,
      bins: [
        {
          binId: 4,
          price: 100,
          reserveX: BigInt(1_000),
          reserveY: BigInt(2_000),
          liquiditySupply: BigInt(10_000),
        },
      ],
    },
    statsSource: "datapi",
  };
}

describe("prepared-statement cache hygiene", () => {
  it("reuses hot SQL and evicts least-recently-used entries past the cap", () => {
    let prepares = 0;
    const fakeDb = {
      prepare: (sql: string) => {
        prepares += 1;
        return { get: () => ({ sql }) };
      },
    };
    const run = (sql: string) => queryOne<{ sql: string }>(fakeDb as unknown as Database, sql);

    run("SELECT 1");
    run("SELECT 1");
    expect(prepares).toBe(1);

    for (let i = 0; i < 600; i += 1) run(`SELECT ${i}`);
    const afterBurst = prepares;
    run("SELECT 599");
    expect(prepares).toBe(afterBurst);
    run("SELECT 1");
    expect(prepares).toBe(afterBurst + 1);
  });
});

describe("streamed snapshot iteration", () => {
  it("returns ordered decoded snapshots without changing the light contract", async () => {
    const dir = tempDir();
    const db = createDatabase(join(dir, "snap.db"));
    try {
      const count = 600;
      db.transaction(() => {
        for (let i = 0; i < count; i += 1) insertPoolSnapshot(db, makeSnapshot(i));
      })();

      const store = createSnapshotStore(db);
      const end = T0 + count * 1_000;
      const full = await Effect.runPromise(store.getSnapshots(POOL, T0, end));
      expect(full).toHaveLength(count);
      expect(full[0]!.timestamp).toBe(T0);
      expect(full[count - 1]!.timestamp).toBe(T0 + (count - 1) * 1_000);
      expect(full[0]!.binArray.bins).toHaveLength(1);

      const light = await Effect.runPromise(store.getLightSnapshots(POOL, T0, end));
      expect(light).toHaveLength(count);
      expect(light[0]!.binArray.bins).toEqual([]);

      const getSeries = store.getSnapshotSeries;
      expect(getSeries).toBeDefined();
      if (getSeries === undefined) throw new Error("getSnapshotSeries must be available");
      const series = await Effect.runPromise(getSeries(POOL, T0, end));
      expect(series).toHaveLength(count);
      expect(series[1]!.currentPrice).toBe(100);
      expect(series[1]!.volume24hUsd).toBe(100_000);
    } finally {
      db.close();
    }
  });
});

describe("replay seed streaming hygiene", () => {
  it("dumpSeed is deterministic and restoreSeed round-trips streamed rows", () => {
    const dir = tempDir();
    const sourcePath = join(dir, "source.db");
    const source = createDatabase(sourcePath);
    try {
      source.transaction(() => {
        for (let i = 0; i < 5; i += 1) insertPoolSnapshot(source, makeSnapshot(i));
        source
          .query("INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)")
          .run("replay_watermark", "42", 1_700_000_000_000);
      })();
    } finally {
      source.close();
    }

    const first = dumpSeed(sourcePath);
    const second = dumpSeed(sourcePath);
    expect(second).toEqual(first);
    expect(first.tables.pool_snapshots).toHaveLength(5);
    expect(first.tables.metadata).toHaveLength(1);

    const restoredPath = join(dir, "restored.db");
    const inserted = restoreSeed(restoredPath, first);
    expect(inserted).toBeGreaterThanOrEqual(6);
    const roundTripped = dumpSeed(restoredPath);
    expect(roundTripped.tables.pool_snapshots).toEqual(first.tables.pool_snapshots);
    expect(roundTripped.tables.metadata).toEqual(first.tables.metadata);

    const metadataTarget = join(dir, "metadata-target.db");
    expect(seedMetadataCache(sourcePath, metadataTarget)).toBe(1);
  });
});

describe("WAL checkpoint guardrail", () => {
  it("truncates an oversized WAL sidecar during lifecycle maintenance", () => {
    const dir = tempDir();
    const dbPath = join(dir, "wal.db");
    const db = createDatabase(dbPath);
    try {
      db.exec("PRAGMA wal_autocheckpoint = 0;");
      db.exec("CREATE TABLE wal_probe (id INTEGER PRIMARY KEY, payload BLOB)");
      const payload = Buffer.alloc(64 * 1024, 7);
      db.transaction(() => {
        const insert = db.query("INSERT INTO wal_probe (payload) VALUES (?)");
        for (let i = 0; i < 200; i += 1) insert.run(payload);
      })();
      const walPath = `${dbPath}-wal`;
      expect(existsSync(walPath)).toBe(true);
      expect(statSync(walPath).size).toBeGreaterThan(8 * 1024 * 1024);

      runDbLifecycleMaintenance(db);

      expect(statSync(walPath).size).toBe(0);
      const check = db.query("PRAGMA wal_checkpoint(PASSIVE)").get() as {
        readonly busy: number;
        readonly log: number;
      };
      expect(check.busy).toBe(0);
      expect(check.log).toBe(0);
    } finally {
      db.close();
    }
  });
});
