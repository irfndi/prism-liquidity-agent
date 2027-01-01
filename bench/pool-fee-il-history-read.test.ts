import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "../engine/db.js";
import { createPositionStore } from "../engine/db/positions.js";

let tmpDir: string;
let dbPath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "prism-fee-il-history-"));
  dbPath = join(tmpDir, "prism.db");
  const db = createDatabase(dbPath);
  seed(db);
  db.close();
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function seed(db: Database): void {
  const insert = db.prepare(
    `INSERT INTO positions (
       position_id, pool_address, position_pubkey, deposited_usd, current_value_usd,
       token_x_symbol, token_y_symbol, active_bin_id, lower_bin_id, upper_bin_id,
       timestamp, cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd,
       closed_at, paper_exited_at, realized_pnl_usd, realized_pnl_sol
     ) VALUES (?, ?, NULL, 100, 100, 'SOL', 'USDC', 5000, 4980, 5020, ?, ?, 0, ?, ?, ?, 0)`,
  );
  insert.run("a1", "PoolA", 1_000, 2.5, 1_500, null, -3);
  insert.run("a2", "PoolA", 1_100, 1.25, 1_900, null, -1);
  insert.run("a3", "PoolA", 1_200, 0, 2_500, null, null);
  insert.run("b1", "PoolB", 1_000, 5, 1_500, null, -3);
  insert.run("p1", "PoolA", 1_300, 4, null, 2_000, -6);
}

function read(pool: string, beforeClosedAtMs?: number, limit = 10) {
  const db = createDatabase(dbPath);
  try {
    const store = createPositionStore(db);
    return Effect.runSync(
      store.getPoolClosedFeeIlHistory!(pool, {
        beforeClosedAtMs,
        limit,
      }),
    );
  } finally {
    db.close();
  }
}

describe("pool fee-vs-IL history read", () => {
  it("returns only the pool's closed rows before the causal cut, newest first", () => {
    const rows = read("PoolA", 2_000);
    expect(rows.map((row) => row.positionId)).toEqual(["a2", "a1"]);
    expect(rows[0]).toMatchObject({
      positionId: "a2",
      poolAddress: "PoolA",
      openedAt: 1_100,
      closedAt: 1_900,
      realizedPnlUsd: -1,
      cumulativeFeesClaimedUsd: 1.25,
    });
  });

  it("includes paper exits through the COALESCE close time and honors the limit", () => {
    const rows = read("PoolA");
    expect(rows.map((row) => [row.positionId, row.closedAt])).toEqual([
      ["a3", 2_500],
      ["p1", 2_000],
      ["a2", 1_900],
      ["a1", 1_500],
    ]);
    expect(rows[0]!.cumulativeFeesClaimedUsd).toBe(0);
    expect(read("PoolA", undefined, 2).map((row) => row.positionId)).toEqual(["a3", "p1"]);
  });
});
