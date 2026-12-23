import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { describe, expect, it } from "vitest";
import { createDatabase } from "../engine/db.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";

describe("migration v27 audit attribution", () => {
  it("adds structured columns without rewriting legacy rows and reopens idempotently", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-audit-v27-"));
    const dbPath = join(dir, "prism.db");
    try {
      const old = new Database(dbPath);
      old.exec(`
        CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO _migrations VALUES (26, 'entry_overhead_usd', 1);
        CREATE TABLE audit (
          id TEXT PRIMARY KEY, timestamp INTEGER, cycle_id TEXT, pool_address TEXT,
          action TEXT, confidence REAL, reasoning TEXT, metrics_json TEXT,
          risk_result_json TEXT, executed INTEGER, paper_trading INTEGER,
          tx_signature TEXT, error TEXT
        );
        INSERT INTO audit (id, timestamp, action, reasoning) VALUES ('legacy', 1, 'ENTER', '[legacy-rule]');
      `);
      old.close();

      const db = createDatabase(dbPath);
      // SAFETY: PRAGMA table_info returns one row per audit column with a name field.
      const columns = db.query("PRAGMA table_info(audit)").all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).toEqual(
        expect.arrayContaining(["rule_ids_json", "policy_version", "position_id"]),
      );
      const legacy = db.query("SELECT rule_ids_json, policy_version, position_id FROM audit").get();
      expect(legacy).toEqual({ rule_ids_json: null, policy_version: null, position_id: null });
      expect(db.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
        version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      expect(
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_audit_position_id'",
          )
          .get(),
      ).toEqual({ name: "idx_audit_position_id" });
      expect(
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_audit_pool_time'",
          )
          .get(),
      ).toEqual({ name: "idx_audit_pool_time" });
      db.close();

      const reopened = createDatabase(dbPath);
      expect(reopened.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
        version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
