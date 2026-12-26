import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { makePosition } from "./helpers.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";

describe("pending close verification state", () => {
  it("migration v28 adds the durable marker", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-close-v28-"));
    const dbPath = join(dir, "prism.db");
    try {
      const old = new Database(dbPath);
      old.exec(`
        CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO _migrations VALUES (27, 'audit_attribution', 1);
        CREATE TABLE positions (position_id TEXT PRIMARY KEY);
      `);
      old.close();
      const db = createDatabase(dbPath);
      // SAFETY: PRAGMA table_info returns one row per positions column with a name field.
      const columns = db.query("PRAGMA table_info(positions)").all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).toContain("close_pending_verification_at");
      expect(columns.map((column) => column.name)).toContain("settlement_direct_leg_proceeds_usd");
      expect(db.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
        version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("excludes pending rows from active queries and clears the marker on close", async () => {
    const db = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* DbService;
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );
    await Effect.runPromise(
      db.savePosition(makePosition({ positionId: "p1", positionPubKey: "pubkey-1" })),
    );
    await Effect.runPromise(db.markClosePendingVerification("p1", 123));
    expect(await Effect.runPromise(db.getAllPositions())).toEqual([]);
    expect(await Effect.runPromise(db.getPendingCloseVerificationPositions())).toEqual(["p1"]);

    await Effect.runPromise(db.clearClosePendingVerification("p1"));
    expect(await Effect.runPromise(db.getAllPositions())).toHaveLength(1);
    await Effect.runPromise(db.markClosePendingVerification("p1", 456));
    await Effect.runPromise(db.closePosition("p1", null));
    expect(await Effect.runPromise(db.getPendingCloseVerificationPositions())).toEqual([]);
  });
});
