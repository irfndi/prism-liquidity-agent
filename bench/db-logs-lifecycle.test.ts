import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import {
  attachVecExtension,
  createDatabase,
  hasVecMemoryTable,
  SQLITE_JOURNAL_SIZE_LIMIT,
} from "../engine/db.js";
import {
  DbLive,
  RETENTION_PRUNE_ROW_BUDGET,
  VEC_MEMORY_MAX_AGE_MS,
  VEC_MEMORY_MAX_ROWS,
} from "../engine/db-service.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";
import { DbService } from "../engine/services.js";
import { createBackup, restoreBackup } from "../engine/backup.js";
import { compactDatabase, compactLegacyAuditMetricsJson } from "../cli/db-maintenance.js";

const tempDirs: string[] = [];

function scratchDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `prism-db-logs-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function run<T, R>(effect: Effect.Effect<T, Error, R>, layer: Layer.Layer<R, never, never>): T {
  // SAFETY: test fixture provides the required service layer and expects no defects.
  return Effect.runSync(Effect.provide(effect, layer) as Effect.Effect<T, Error, never>);
}

function seedLegacyAudit(db: Database, count: number, nowMs: number): void {
  const bins = Array.from({ length: 70 }, (_, index) => ({
    binId: index,
    reserveX: "1234567890123456789012345",
    reserveY: "1234567890123456789012345",
    liquiditySupply: "999999999999999999",
  }));
  const metrics = JSON.stringify({
    feeIlRatio: 2.75,
    volumeAuthenticity: 0.91,
    binUtilization: 0.42,
    tvlUsd: 123_456.78,
    binArray: {
      lowerBinId: -12,
      upperBinId: 14,
      activeBinId: 3,
      binStep: 20,
      reservesKnown: true,
      bins,
    },
  });
  const statement = db.prepare(
    `INSERT INTO audit (id, timestamp, cycle_id, pool_address, action, confidence, reasoning, metrics_json, risk_result_json, executed, paper_trading)
     VALUES (?, ?, ?, ?, 'HOLD', 0.5, 'legacy', ?, '{}', 0, 1)`,
  );
  db.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      statement.run(`legacy-${index}`, nowMs - index, `cycle-${index}`, "LegacyPool", metrics);
    }
  })();
}

function makeArchiveDb(dbPath: string): void {
  const db = createDatabase(dbPath);
  try {
    db.run(
      `INSERT INTO positions (position_id, pool_address, deposited_usd, current_value_usd, timestamp, cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd)
       VALUES ('pos-1', 'PoolA', 20, 21, 1780000000000, 0, 0)`,
    );
    db.run(
      `INSERT INTO audit (id, timestamp, cycle_id, pool_address, action, executed)
       VALUES ('aud-1', ?, 'cycle-1', 'PoolA', 'HOLD', 1)`,
      [Date.now()],
    );
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

interface SpawnCliResult {
  readonly status: number;
  readonly output: string;
}

function spawnCli(args: string[], env: Record<string, string>): SpawnCliResult {
  const result = Bun.spawnSync(
    [process.execPath, path.join(process.cwd(), "cli", "index.ts"), ...args],
    {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1", ...env },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    },
  );
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  return { status: result.exitCode ?? -1, output: decode(result.stdout) + decode(result.stderr) };
}

const ORIGINAL_ENV = {
  PRISM_LOGS_DIR: process.env.PRISM_LOGS_DIR,
  PRISM_AUDIT_LOG_MAX_MB: process.env.PRISM_AUDIT_LOG_MAX_MB,
  PRISM_AUDIT_LOG_MAX_FILES: process.env.PRISM_AUDIT_LOG_MAX_FILES,
  HELIUS_API_KEY: process.env.HELIUS_API_KEY,
  WALLET_PRIVATE_KEY: process.env.WALLET_PRIVATE_KEY,
};

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("chunked SQLite retention pruning", () => {
  it("drains >2,500 old audit rows across bounded chunks without losing recent rows", () => {
    const dir = scratchDir("audit-chunk");
    const dbPath = path.join(dir, "prism.db");
    const nowMs = Date.now();
    const oldCount = 12_500;
    const seed = createDatabase(dbPath);
    try {
      const statement = seed.prepare(
        `INSERT INTO audit (id, timestamp, cycle_id, pool_address, action, executed)
         VALUES (?, ?, 'cycle', 'OldPool', 'HOLD', 0)`,
      );
      seed.transaction(() => {
        for (let index = 0; index < oldCount; index += 1) {
          statement.run(`old-${index}`, nowMs - 40 * 86_400_000 - index);
        }
        for (let index = 0; index < 25; index += 1) {
          statement.run(`fresh-${index}`, nowMs - index);
        }
      })();
    } finally {
      seed.close();
    }
    const layer = DbLive(dbPath);
    const first = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* db.pruneAudit(nowMs - 30 * 86_400_000);
      }),
      layer,
    );
    // Budgeted backlog drain: one prune call keeps deleting chunks until the
    // old backlog is gone (well under the row budget), not a fixed 10k cap.
    expect(first).toBe(oldCount);
    expect(oldCount).toBeLessThan(RETENTION_PRUNE_ROW_BUDGET);
    const second = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const pruned = yield* db.pruneAudit(nowMs - 30 * 86_400_000);
        const recent = yield* db.getRecentAudit(100);
        return { pruned, ids: recent.map((row) => row.id) };
      }),
      layer,
    );
    expect(second.pruned).toBe(0);
    expect(second.ids).toHaveLength(25);
    expect(second.ids.every((id) => id.startsWith("fresh-"))).toBe(true);
  });

  it("chunk-prunes pool_snapshots and signal_snapshots while keeping recent rows", () => {
    const dir = scratchDir("snapshot-signal");
    const dbPath = path.join(dir, "prism.db");
    const nowMs = Date.now();
    const cutoff = nowMs - 30 * 86_400_000;
    const seed = createDatabase(dbPath);
    try {
      const insertSnapshot = seed.prepare(
        `INSERT INTO pool_snapshots (pool_address, timestamp, active_bin_id, tvl_usd, volume_24h_usd, fees_24h_usd, apr, current_price, bin_step, bin_array_json)
         VALUES (?, ?, 0, 1, 1, 1, 1, 1, 20, '{}')`,
      );
      const insertSignal = seed.prepare(
        `INSERT INTO signal_snapshots (pool_address, timestamp, fee_il_ratio, volume_authenticity, bin_utilization, tvl_usd, tvl_velocity, volatility_stddev, bin_step, action, confidence)
         VALUES (?, ?, 1, 1, 1, 1, 0, 0, 20, 'HOLD', 0.5)`,
      );
      seed.transaction(() => {
        for (let index = 0; index < 2505; index += 1) {
          insertSnapshot.run("OldPool", cutoff - index - 1);
          insertSignal.run("OldPool", cutoff - index - 1);
        }
        for (let index = 0; index < 4; index += 1) {
          insertSnapshot.run("FreshPool", nowMs - index);
          insertSignal.run("FreshPool", nowMs - index);
        }
      })();
    } finally {
      seed.close();
    }
    const layer = DbLive(dbPath);
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const snapshots = yield* db.pruneSnapshots(cutoff);
        const signals = yield* db.pruneSignalSnapshots(cutoff);
        return {
          snapshots,
          signals,
          oldSnapshots: yield* db.getSnapshotCount("OldPool"),
          freshSnapshots: yield* db.getSnapshotCount("FreshPool"),
          oldSignals: yield* db.getSignalSnapshots("OldPool", 0, nowMs + 1),
          freshSignals: yield* db.getSignalSnapshots("FreshPool", 0, nowMs + 1),
        };
      }),
      layer,
    );
    expect(result.snapshots).toBe(2505);
    expect(result.signals).toBe(2505);
    expect(result.oldSnapshots).toBe(0);
    expect(result.freshSnapshots).toBe(4);
    expect(result.oldSignals).toEqual([]);
    expect(result.freshSignals).toHaveLength(4);
  });

  it("prunes expired and over-age legacy vec_memory rows and clamps insert TTL", () => {
    const dir = scratchDir("vec-age");
    const dbPath = path.join(dir, "prism.db");
    const nowMs = Date.now();
    const seed = createDatabase(dbPath);
    try {
      if (!hasVecMemoryTable(seed)) return;
      const insert = seed.prepare(
        `INSERT INTO vec_memory (embedding, id, category, content, createdAt, expiresAt)
         VALUES (vec_f32(?), ?, 'pattern', ?, ?, ?)`,
      );
      const insertKey = seed.prepare(
        `INSERT INTO vec_memory_keys (rowid, category, pool_address, content, expiresAt, createdAt)
         VALUES (?, 'pattern', NULL, ?, ?, ?)`,
      );
      const vector = new Float32Array(384).fill(0.01);
      const insertRow = (
        id: string,
        content: string,
        createdAt: number,
        expiresAt: number,
      ): void => {
        const result = insert.run(vector, id, content, createdAt, expiresAt);
        insertKey.run(Number(result.lastInsertRowid), content, expiresAt, createdAt);
      };
      insertRow("expired", "expired row", nowMs - 2 * 86_400_000, nowMs - 1000);
      insertRow("legacy", "legacy over-age row", nowMs - 60 * 86_400_000, nowMs + 30 * 86_400_000);
      insertRow("recent", "recent row", nowMs - 1000, nowMs + 86_400_000);
    } finally {
      seed.close();
    }
    const layer = DbLive(dbPath);
    const pruned = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const removed = yield* db.pruneMemory();
        yield* db.insertMemory({ content: "outcome row", category: "outcome" });
        return removed;
      }),
      layer,
    );
    expect(pruned).toBe(2);
    const check = new Database(dbPath, { readonly: true });
    attachVecExtension(check);
    try {
      // SAFETY: vec_memory rows expose a TEXT content column.
      const rows = check.query("SELECT content FROM vec_memory ORDER BY content").all() as Array<{
        content: string;
      }>;
      const contents = rows.map((row) => row.content);
      expect(contents).toEqual(["outcome row", "recent row"]);
      // SAFETY: vec_memory auxiliary columns are stored as DOUBLE/INTEGER values.
      const outcome = check
        .query("SELECT createdAt, expiresAt FROM vec_memory WHERE content = 'outcome row'")
        .get() as { createdAt: number; expiresAt: number };
      expect(outcome.expiresAt).toBeGreaterThan(outcome.createdAt);
      expect(VEC_MEMORY_MAX_AGE_MS).toBe(30 * 86_400_000);
    } finally {
      check.close();
    }
  });

  it("caps vec_memory at VEC_MEMORY_MAX_ROWS, dropping only the oldest rows, and re-asserts the cap under live inserts", () => {
    const dir = scratchDir("vec-cap");
    const dbPath = path.join(dir, "prism.db");
    const nowMs = Date.now();
    const seededRows = VEC_MEMORY_MAX_ROWS + 5;
    const seed = createDatabase(dbPath);
    try {
      if (!hasVecMemoryTable(seed)) return;
      const insert = seed.prepare(
        `INSERT INTO vec_memory (embedding, id, category, content, createdAt, expiresAt)
         VALUES (vec_f32(?), ?, 'pattern', ?, ?, ?)`,
      );
      const insertKey = seed.prepare(
        `INSERT INTO vec_memory_keys (rowid, category, pool_address, content, expiresAt, createdAt)
         VALUES (?, 'pattern', NULL, ?, ?, ?)`,
      );
      const vector = new Float32Array(384).fill(0.01);
      seed.transaction(() => {
        for (let index = 0; index < seededRows; index += 1) {
          const createdAt = nowMs - (seededRows - index) * 1000;
          const expiresAt = nowMs + 86_400_000;
          const result = insert.run(
            vector,
            `cap-${index}`,
            `cap row ${index}`,
            createdAt,
            expiresAt,
          );
          insertKey.run(Number(result.lastInsertRowid), `cap row ${index}`, expiresAt, createdAt);
        }
      })();
    } finally {
      seed.close();
    }
    const layer = DbLive(dbPath);
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const removed = yield* db.pruneMemory();
        yield* db.insertMemory({ content: "live row", category: "pattern" });
        const removedAfterLiveInsert = yield* db.pruneMemory();
        return { removed, removedAfterLiveInsert };
      }),
      layer,
    );
    expect(result.removed).toBe(5);
    // The cap is a bound on excess, not a wipe: one live insert beyond the cap
    // pushes out only the oldest row and the newly inserted row is kept.
    expect(result.removedAfterLiveInsert).toBe(1);
    const check = new Database(dbPath, { readonly: true });
    attachVecExtension(check);
    try {
      // SAFETY: COUNT(*) returns one row with an integer `n` column.
      const count = check.query("SELECT COUNT(*) AS n FROM vec_memory").get() as { n: number };
      expect(count.n).toBe(VEC_MEMORY_MAX_ROWS);
      // SAFETY: vec_memory rows expose a TEXT content column.
      const contents = (
        check.query("SELECT content FROM vec_memory ORDER BY createdAt ASC").all() as Array<{
          content: string;
        }>
      ).map((row) => row.content);
      expect(contents[0]).toBe("cap row 6");
      expect(contents).not.toContain("cap row 5");
      expect(contents).toContain("live row");
    } finally {
      check.close();
    }
  });
});

describe("SQLite schema contract", () => {
  it("mirrors the highest applied migration into PRAGMA user_version for fresh and pre-contract databases", () => {
    const dir = scratchDir("schema-contract");
    const dbPath = path.join(dir, "prism.db");
    const fresh = createDatabase(dbPath);
    try {
      expect(fresh.query("PRAGMA user_version").get()).toEqual({
        user_version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      // Simulate a database created before the contract existed (live DBs on
      // the older build report user_version 0 while _migrations is at 54).
      fresh.exec("PRAGMA user_version = 0");
    } finally {
      fresh.close();
    }
    const reopened = createDatabase(dbPath);
    try {
      expect(reopened.query("PRAGMA user_version").get()).toEqual({
        user_version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      expect(reopened.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({
        v: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
    } finally {
      reopened.close();
    }
  });

  it("serves the EXIT-by-time report query from the partial index instead of a full scan", () => {
    const dir = scratchDir("exit-index-plan");
    const dbPath = path.join(dir, "prism.db");
    const db = createDatabase(dbPath);
    try {
      const insert = db.prepare(
        `INSERT INTO position_events (id, pool_address, position_pubkey, position_id, event, value_usd, fees_usd, price, metadata, created_at)
         VALUES (?, ?, NULL, ?, ?, 1, 1, 1, ?, ?)`,
      );
      const events = ["ENTER", "EXIT", "CLAIM", "REBALANCE", "COMPOUND"];
      db.transaction(() => {
        for (let index = 0; index < 500; index += 1) {
          const event = events[index % events.length]!;
          insert.run(
            `evt-${index}`,
            `pool-${index % 10}`,
            `pos-${index}`,
            event,
            JSON.stringify({ reason: "oor" }),
            1_700_000_000_000 + index,
          );
        }
      })();
      // SAFETY: `EXPLAIN QUERY PLAN` always returns rows shaped `{ detail }` in SQLite.
      const planRows = db
        .query(
          `EXPLAIN QUERY PLAN SELECT json_extract(metadata, '$.reason') AS reason, COUNT(*) AS n
             FROM position_events
             WHERE event = 'EXIT' AND created_at >= ?
             GROUP BY 1 ORDER BY n DESC`,
        )
        .all(1_700_000_000_000) as Array<{ detail: string }>;
      const plan = planRows.map((row) => row.detail).join(" | ");
      expect(plan).toContain("USING INDEX idx_position_events_exit_time");
      expect(plan).not.toMatch(/\bSCAN position_events\b/);
    } finally {
      db.close();
    }
  });
});

describe("SQLite lifecycle pragmas and permissions", () => {
  it("applies the lean R20 pragmas and 0600 permissions on DB open", () => {
    const dir = scratchDir("open-pragmas");
    const dbPath = path.join(dir, "prism.db");
    const db = createDatabase(dbPath);
    try {
      const pragma = (name: string): number => {
        // SAFETY: each PRAGMA below returns a single named integer column.
        const row = db.query(`PRAGMA ${name}`).get() as Record<string, number>;
        return Number(row[name]);
      };
      expect(pragma("journal_size_limit")).toBe(SQLITE_JOURNAL_SIZE_LIMIT);
      expect(SQLITE_JOURNAL_SIZE_LIMIT).toBe(32 * 1024 * 1024);
      expect(pragma("cache_size")).toBe(-4_000);
      expect(pragma("mmap_size")).toBe(0);
      expect(pragma("temp_store")).toBe(1); // FILE
      expect(pragma("wal_autocheckpoint")).toBe(1_000);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
    } finally {
      db.close();
    }
  });
});

describe("prism db compact", () => {
  it("compacts legacy audit metrics_json, shrinks the file, and enables incremental auto_vacuum", () => {
    const dir = scratchDir("compact");
    const dbPath = path.join(dir, "prism.db");
    const lockfilePath = path.join(dir, "dev.lock");
    const nowMs = Date.now();
    const seed = createDatabase(dbPath);
    try {
      seedLegacyAudit(seed, 20, nowMs);
      seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      seed.close();
    }
    const beforeBytes = fs.statSync(dbPath).size;

    const dryRun = compactDatabase({ dbPath, lockfilePath, dryRun: true, nowMs });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.compactedLegacyAuditRows).toBe(20);
    expect(fs.statSync(dbPath).size).toBe(beforeBytes);
    expect(dryRun.after.autoVacuum).toBe(0);

    const report = compactDatabase({ dbPath, lockfilePath, nowMs });
    expect(report.compactedLegacyAuditRows).toBe(20);
    expect(report.after.bytes).toBeLessThan(beforeBytes);
    expect(report.after.autoVacuum).toBe(2);
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);

    const check = new Database(dbPath, { readonly: true });
    try {
      // SAFETY: read-only audit query selects the TEXT metrics_json column for one row.
      const row = check.query("SELECT metrics_json FROM audit WHERE id = 'legacy-0'").get() as {
        metrics_json: string;
      };
      // SAFETY: compacted audit metrics_json is a JSON object with the documented PoolMetrics shape.
      const metrics = JSON.parse(row.metrics_json) as {
        feeIlRatio: number;
        volumeAuthenticity: number;
        binUtilization: number;
        tvlUsd: number;
        binArray: {
          lowerBinId: number;
          upperBinId: number;
          activeBinId: number;
          binStep: number;
          reservesKnown: boolean;
          bins: unknown[];
        };
      };
      expect(metrics.feeIlRatio).toBe(2.75);
      expect(metrics.volumeAuthenticity).toBe(0.91);
      expect(metrics.binUtilization).toBe(0.42);
      expect(metrics.tvlUsd).toBe(123_456.78);
      expect(metrics.binArray.lowerBinId).toBe(-12);
      expect(metrics.binArray.upperBinId).toBe(14);
      expect(metrics.binArray.activeBinId).toBe(3);
      expect(metrics.binArray.binStep).toBe(20);
      expect(metrics.binArray.reservesKnown).toBe(true);
      expect(metrics.binArray.bins).toEqual([]);
      // SAFETY: COUNT(*) returns a single integer row.
      const count = check.query("SELECT COUNT(*) AS n FROM audit").get() as { n: number };
      expect(count.n).toBe(20);
      // SAFETY: PRAGMA auto_vacuum returns a single integer row.
      const autoVacuum = check.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number };
      expect(autoVacuum.auto_vacuum).toBe(2);
    } finally {
      check.close();
    }
    expect(compactLegacyAuditMetricsJson('{"binArray":{"bins":[]}}')).toBeNull();
  });

  it("compacts a pre-v57 database whose vec_memory_keys shadow table does not exist", () => {
    const dir = scratchDir("compact-prev57");
    const dbPath = path.join(dir, "prism.db");
    const lockfilePath = path.join(dir, "dev.lock");
    const nowMs = Date.now();
    const seed = createDatabase(dbPath);
    try {
      if (!hasVecMemoryTable(seed)) return;
      seed
        .prepare(
          `INSERT INTO vec_memory (embedding, id, category, content, createdAt, expiresAt)
           VALUES (vec_f32(?), 'pre-v57', 'warning', 'expired pre-v57 row', ?, ?)`,
        )
        .run(new Float32Array(384).fill(0.01), nowMs - 60_000, nowMs - 1000);
      seed.exec("DROP TABLE vec_memory_keys");
      seed.run("DELETE FROM _migrations WHERE version = 57");
    } finally {
      seed.close();
    }
    const report = compactDatabase({ dbPath, lockfilePath, nowMs });
    expect(report.prunedVecMemoryRows).toBe(1);
    const check = new Database(dbPath, { readonly: true });
    attachVecExtension(check);
    try {
      // SAFETY: COUNT(*) returns one integer `n` column.
      const count = check.query("SELECT COUNT(*) AS n FROM vec_memory").get() as { n: number };
      expect(count.n).toBe(0);
    } finally {
      check.close();
    }
  });

  it("refuses to run while dev.lock names a live daemon", () => {
    const dir = scratchDir("compact-lock");
    const dbPath = path.join(dir, "prism.db");
    const lockfilePath = path.join(dir, "dev.lock");
    const nowMs = Date.now();
    const seed = createDatabase(dbPath);
    try {
      seedLegacyAudit(seed, 2, nowMs);
      seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      seed.close();
    }
    fs.writeFileSync(lockfilePath, JSON.stringify({ pid: process.pid, timestamp: Date.now() }), {
      mode: 0o600,
    });
    const sizeBefore = fs.statSync(dbPath).size;
    expect(() => compactDatabase({ dbPath, lockfilePath, nowMs })).toThrow(
      /refusing to run offline DB maintenance: prism dev is running/,
    );
    expect(fs.statSync(dbPath).size).toBe(sizeBefore);

    const configDir = path.join(dir, "config");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "dev.lock"),
      JSON.stringify({ pid: process.pid, timestamp: Date.now() }),
      { mode: 0o600 },
    );
    const cli = spawnCli(["db", "compact", "--db", dbPath, "--json"], {
      PRISM_CONFIG_DIR: configDir,
      PRISM_LOGS_DIR: path.join(dir, "logs"),
    });
    expect(cli.status).toBe(1);
    expect(cli.output).toContain("refusing to run offline DB maintenance");
  });
});

describe("backup safety, rotation, and permissions", () => {
  it("rotates old backup archives with --keep N and writes 0600 files", async () => {
    const dir = scratchDir("backup-keep");
    const dbPath = path.join(dir, "live", "prism.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    makeArchiveDb(dbPath);
    const parent = path.join(dir, "archives");
    fs.mkdirSync(parent, { recursive: true });
    const results = [];
    for (let index = 0; index < 3; index += 1) {
      const outDir = path.join(parent, `prism-backup-${index + 1}`);
      results.push(
        await createBackup({
          sources: [{ path: dbPath }],
          outDir,
          now: 1_790_000_000_000 + index,
          keep: 2,
        }),
      );
    }
    const remaining = fs
      .readdirSync(parent)
      .filter((name) => name.startsWith("prism-backup-"))
      .sort();
    expect(remaining).toEqual(["prism-backup-2", "prism-backup-3"]);
    for (const result of results.slice(1)) {
      const manifest = path.join(result.dir, "manifest.json");
      const checksums = path.join(result.dir, "SHA256SUMS");
      expect(fs.statSync(manifest).mode & 0o777).toBe(0o600);
      expect(fs.statSync(checksums).mode & 0o777).toBe(0o600);
      for (const entry of result.manifest.databases) {
        expect(fs.statSync(path.join(result.dir, entry.artifact)).mode & 0o777).toBe(0o600);
      }
    }
  });

  it("refuses restore while dev.lock is active unless --force is passed", async () => {
    const dir = scratchDir("restore-lock");
    const dbPath = path.join(dir, "live", "prism.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    makeArchiveDb(dbPath);
    const archive = await createBackup({
      sources: [{ path: dbPath }],
      outDir: path.join(dir, "archive"),
      now: 1_790_000_000_000,
    });
    const configDir = path.join(dir, "config");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "dev.lock"),
      JSON.stringify({ pid: process.pid, timestamp: Date.now() }),
      { mode: 0o600 },
    );
    const target = path.join(dir, "restored");
    const env = {
      PRISM_CONFIG_DIR: configDir,
      PRISM_LOGS_DIR: path.join(dir, "logs"),
    };
    const blocked = spawnCli(["restore", archive.dir, "--target-dir", target, "--json"], env);
    expect(blocked.status).toBe(1);
    expect(blocked.output).toContain("refusing to restore while prism dev is running");

    const forced = spawnCli(
      ["restore", archive.dir, "--target-dir", target, "--force", "--json"],
      env,
    );
    expect(forced.status).toBe(0);
    expect(forced.output).toContain("WARNING: prism dev is running");
    expect(fs.existsSync(path.join(target, archive.manifest.databases[0]!.artifact))).toBe(true);
  });

  it("still restores cleanly into a fresh directory when no lock is active", async () => {
    const dir = scratchDir("restore-ok");
    const dbPath = path.join(dir, "live", "prism.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    makeArchiveDb(dbPath);
    const archive = await createBackup({
      sources: [{ path: dbPath }],
      outDir: path.join(dir, "archive"),
      now: 1_790_000_000_000,
    });
    const report = await restoreBackup({
      archiveDir: archive.dir,
      targetDir: path.join(dir, "restored"),
      now: 1_790_000_000_100,
    });
    expect(report.problems).toEqual([]);
    expect(report.entries).toHaveLength(1);
  });
});

describe("audit logger rotation, compression, permissions, and redaction", () => {
  it("redacts secrets on raw console output via installOutputRedaction", () => {
    const dir = scratchDir("console-redact");
    const secret = "SuperSecretConsoleKey1234567890";
    const script = `import { installOutputRedaction } from "./engine/logger.ts"; installOutputRedaction(); console.log("key=" + process.env.HELIUS_API_KEY); console.error("url https://mainnet.helius-rpc.com/?api-key=" + process.env.HELIUS_API_KEY);`;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, HELIUS_API_KEY: secret, PRISM_LOGS_DIR: dir, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    const output =
      new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(output).not.toContain(secret);
    expect(output).toContain("[REDACTED]");
  });
});
