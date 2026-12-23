/**
 * Unscorable-close attribution: a close whose realized PnL could not be priced
 * keeps `realized_pnl_usd` NULL, and `prism ledger-repair --mark-unscorable`
 * records why. The marking must be idempotent, must never touch a row that was
 * priced (then or later), and must never touch an open position.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "vitest";
import { markUnscorableCloses, readUnscorableSummary } from "../engine/pnl-unscorable.js";

const NOW = 1_800_000_000_000;

function makeDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE positions (
      position_id TEXT PRIMARY KEY, pool_address TEXT, closed_at INTEGER, realized_pnl_usd REAL
    );
    CREATE TABLE position_events (
      id TEXT PRIMARY KEY, pool_address TEXT, position_pubkey TEXT, position_id TEXT, event TEXT,
      value_usd REAL, fees_usd REAL, price REAL, metadata TEXT, created_at INTEGER
    );
  `);
  return db;
}

function insertPosition(
  db: Database,
  positionId: string,
  closedAt: number | null,
  realizedPnlUsd: number | null,
): void {
  db.query(
    "INSERT INTO positions (position_id, pool_address, closed_at, realized_pnl_usd) VALUES (?, ?, ?, ?)",
  ).run(positionId, "Pool1111111111111111111111111111111111111111", closedAt, realizedPnlUsd);
}

describe("markUnscorableCloses", () => {
  it("marks an unpriced close once and is idempotent on replay", () => {
    const db = makeDb();
    insertPosition(db, "pos-a", NOW - 1_000, null);
    const rows = [
      { positionId: "pos-a", poolAddress: "Pool1", reason: "pool token mints unknown" },
    ];

    expect(markUnscorableCloses(db, rows, NOW)).toBe(1);
    expect(markUnscorableCloses(db, rows, NOW)).toBe(0);

    const events = db
      .query<{ event: string; metadata: string }, []>(
        "SELECT event, metadata FROM position_events WHERE position_id = 'pos-a'",
      )
      .all();
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe("PNL_UNSCORED");
    expect(JSON.parse(events[0]?.metadata ?? "{}")).toMatchObject({
      kind: "pnl-unscored",
      reason: "pool token mints unknown",
    });
  });

  it("never marks a priced close or an open position", () => {
    const db = makeDb();
    insertPosition(db, "priced", NOW - 1_000, -3.5);
    insertPosition(db, "open", null, null);

    const marked = markUnscorableCloses(
      db,
      [
        { positionId: "priced", poolAddress: "Pool1", reason: "would-be reason" },
        { positionId: "open", poolAddress: "Pool1", reason: "would-be reason" },
        { positionId: "missing", poolAddress: "Pool1", reason: "would-be reason" },
      ],
      NOW,
    );

    expect(marked).toBe(0);
    expect(db.query("SELECT COUNT(*) AS n FROM position_events").get()).toEqual({ n: 0 });
  });

  it("tallies marked rows by reason", () => {
    const db = makeDb();
    insertPosition(db, "pos-a", NOW - 1_000, null);
    insertPosition(db, "pos-b", NOW - 2_000, null);
    insertPosition(db, "pos-c", NOW - 3_000, null);
    markUnscorableCloses(
      db,
      [
        { positionId: "pos-a", poolAddress: "Pool1", reason: "interim claims" },
        { positionId: "pos-b", poolAddress: "Pool1", reason: "interim claims" },
        { positionId: "pos-c", poolAddress: "Pool1", reason: "quarantined: empty_reap" },
      ],
      NOW,
    );

    expect(readUnscorableSummary(db)).toEqual({
      count: 3,
      byReason: { "interim claims": 2, "quarantined: empty_reap": 1 },
    });
  });
});
