import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, hasVecMemoryTable } from "../engine/db.js";
import { createPositionStore } from "../engine/db/positions.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";

let tmpDir: string;
let dbPath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "prism-positions-ledger-index-"));
  dbPath = join(tmpDir, "prism.db");
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function run<T, E>(effect: Effect.Effect<T, E>): T {
  return Effect.runSync(effect);
}

function seedLedger(db: Database, rowsPerPool = 30, poolCount = 3): void {
  const insert = db.prepare(
    `INSERT INTO positions (
       position_id, pool_address, position_pubkey, deposited_usd, current_value_usd,
       token_x_symbol, token_y_symbol, active_bin_id, lower_bin_id, upper_bin_id,
       timestamp, cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd,
       closed_at, paper_exited_at, realized_pnl_usd, realized_pnl_sol
     ) VALUES (?, ?, ?, 100, 101, 'SOL', 'USDC', 5000, 4980, 5020, ?, 0, 0, ?, ?, ?, ?)`,
  );
  const base = 1_700_000_000_000;
  db.transaction(() => {
    for (let pool = 0; pool < poolCount; pool += 1) {
      const poolAddress = `LedgerPool${pool}${"1".repeat(35)}`;
      for (let index = 0; index < rowsPerPool; index += 1) {
        const t = base + pool * 100_000 + index * 1000;
        const paper = index % 4 === 0;
        insert.run(
          `pos-${pool}-${index}`,
          poolAddress,
          paper ? null : `pub-${pool}-${index}`,
          t,
          paper ? null : t + 200,
          paper ? t + 300 : null,
          index % 13 === 0 ? null : index % 3 === 0 ? -2.5 : 1.25,
          index % 5 === 0 ? null : index % 3 === 0 ? -0.02 : 0.01,
        );
      }
    }
  })();
}

describe("positions closed-ledger indexes", () => {
  it("plans the hot closed-ledger reads as index seeks without temp b-trees", () => {
    const db = createDatabase(dbPath);
    try {
      seedLedger(db);
      const plan = (sql: string, ...params: Array<string | number | null>) =>
        // SAFETY: EXPLAIN QUERY PLAN rows always carry a string `detail` field.
        (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
          .map((row) => row.detail)
          .join(" | ");
      const recent = plan(
        `SELECT realized_pnl_usd, realized_pnl_sol, COALESCE(closed_at, paper_exited_at) AS closed_at
           FROM positions INDEXED BY idx_positions_closed_expr
           WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
             AND realized_pnl_usd IS NOT NULL AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308
             AND COALESCE(closed_at, paper_exited_at) > ?
           ORDER BY COALESCE(closed_at, paper_exited_at) DESC, timestamp DESC LIMIT ?`,
        1,
        100,
      );
      expect(recent).toContain("idx_positions_closed_expr");
      expect(recent).not.toMatch(/\bSCAN positions\b/);
      expect(recent).not.toContain("TEMP B-TREE");

      const perPool = plan(
        `SELECT position_id, pool_address, realized_pnl_usd, deposited_usd,
                COALESCE(closed_at, paper_exited_at) AS closed_at, timestamp, rowid
           FROM positions INDEXED BY idx_positions_pool_closed_expr
           WHERE pool_address = ? AND COALESCE(closed_at, paper_exited_at) IS NOT NULL
           ORDER BY COALESCE(closed_at, paper_exited_at) DESC, timestamp DESC, rowid DESC LIMIT ?`,
        "LedgerPool0" + "1".repeat(35),
        25,
      );
      expect(perPool).toContain("idx_positions_pool_closed_expr");
      expect(perPool).not.toMatch(/\bSCAN positions\b/);
      expect(perPool).not.toContain("TEMP B-TREE");

      const usdSum = plan(
        `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
           WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
             AND realized_pnl_usd IS NOT NULL AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
      );
      expect(usdSum).toContain("idx_positions_closed_realized_usd");
      expect(usdSum).not.toMatch(/\bSCAN positions\b/);

      const solSum = plan(
        `SELECT SUM(realized_pnl_sol) AS s, COUNT(realized_pnl_sol) AS n FROM positions
           WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
             AND realized_pnl_sol IS NOT NULL AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308`,
      );
      expect(solSum).toContain("idx_positions_closed_realized_sol");
      expect(solSum).not.toMatch(/\bSCAN positions\b/);
    } finally {
      db.close();
    }
  });

  it("bounded per-pool observations match the full ledger order and window", () => {
    const db = createDatabase(dbPath);
    try {
      seedLedger(db, 30, 3);
      const store = createPositionStore(db);
      const observations = store.getClosedPnlObservations;
      const totalsRead = store.getClosedRealizedTotals;
      if (observations === undefined || totalsRead === undefined) {
        throw new Error("missing closed-ledger reads");
      }
      const pools = [0, 1, 2].map((pool) => `LedgerPool${pool}${"1".repeat(35)}`);
      const full = run(observations());
      const bounded = run(observations({ poolAddresses: pools, perPoolLimit: 5 }));
      expect(bounded).toHaveLength(15);
      for (const poolAddress of pools) {
        expect(bounded.filter((row) => row.poolAddress === poolAddress)).toEqual(
          full.filter((row) => row.poolAddress === poolAddress).slice(0, 5),
        );
      }
      const totals = run(totalsRead());
      const closed = run(store.getClosedPositions());
      expect(totals.realizedPnlUsd).toBe(
        closed.reduce(
          (sum, row) =>
            row.realizedPnlUsd !== null && Number.isFinite(row.realizedPnlUsd)
              ? sum + row.realizedPnlUsd
              : sum,
          0,
        ),
      );
      const knownSol = closed
        .map((row) => row.realizedPnlSol)
        .filter((value): value is number => value != null && Number.isFinite(value));
      expect(totals.realizedPnlSol).toBe(
        knownSol.length > 0 ? knownSol.reduce((sum, value) => sum + value, 0) : null,
      );
    } finally {
      db.close();
    }
  });

  it("migrates a pre-v56 database with vec0 loaded while a reader holds a snapshot", () => {
    const seed = createDatabase(dbPath);
    try {
      seedLedger(seed, 20, 3);
      seed.exec("DROP INDEX IF EXISTS idx_positions_closed_expr");
      seed.exec("DROP INDEX IF EXISTS idx_positions_pool_closed_expr");
      seed.exec("DROP INDEX IF EXISTS idx_positions_closed_realized_usd");
      seed.exec("DROP INDEX IF EXISTS idx_positions_closed_realized_sol");
      seed.run("DELETE FROM _migrations WHERE version >= 56");
      seed.exec("PRAGMA user_version = 55");
    } finally {
      seed.close();
    }
    const reader = new Database(dbPath, { readonly: true });
    try {
      reader.exec("BEGIN");
      // SAFETY: COUNT(*) always returns one integer `n` column.
      const before = reader.query("SELECT COUNT(*) AS n FROM positions").get() as { n: number };
      expect(before.n).toBe(60);
      const migrated = createDatabase(dbPath);
      try {
        expect(migrated.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({
          v: MAX_SUPPORTED_DB_MIGRATION_VERSION,
        });
        expect(migrated.query("PRAGMA user_version").get()).toEqual({
          user_version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
        });
        // SAFETY: sqlite_master index rows have a string `name` column.
        const indexes = (
          migrated
            .query(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_positions_%'",
            )
            .all() as Array<{ name: string }>
        ).map((row) => row.name);
        expect(indexes).toEqual(
          expect.arrayContaining([
            "idx_positions_closed_expr",
            "idx_positions_pool_closed_expr",
            "idx_positions_closed_realized_usd",
            "idx_positions_closed_realized_sol",
          ]),
        );
        expect(migrated.query("SELECT COUNT(*) AS n FROM positions").get()).toEqual({ n: 60 });
        // vec0 stays loaded/queryable across the upgrade when available.
        if (hasVecMemoryTable(migrated)) {
          expect(migrated.query("SELECT 1 FROM vec_memory LIMIT 1").all()).toEqual([]);
        }
      } finally {
        migrated.close();
      }
      // SAFETY: COUNT(*) always returns one integer `n` column.
      const during = reader.query("SELECT COUNT(*) AS n FROM positions").get() as { n: number };
      expect(during.n).toBe(60);
      reader.exec("COMMIT");
    } finally {
      reader.close();
    }
  });
});
