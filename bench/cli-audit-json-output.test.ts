import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const CLI = join(import.meta.dirname, "..", "cli", "index.ts");
const FINDING_COUNT = 400;

function seedAuditDb(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY,
        closed_at INTEGER,
        position_pubkey TEXT,
        deposited_usd REAL,
        realized_pnl_usd REAL,
        cumulative_fees_claimed_usd REAL,
        cumulative_rewards_claimed_usd REAL
      );
      CREATE TABLE position_events (
        position_id TEXT,
        value_usd REAL,
        metadata TEXT,
        event TEXT,
        fees_usd REAL,
        created_at INTEGER
      );
    `);
    const now = Date.now();
    const insertPosition = db.query(
      `INSERT INTO positions (
         position_id, closed_at, position_pubkey, deposited_usd,
         realized_pnl_usd, cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd
       ) VALUES (?, ?, NULL, 10, 0, 0, 0)`,
    );
    const insertEvent = db.query(
      `INSERT INTO position_events (
         position_id, value_usd, metadata, event, fees_usd, created_at
       ) VALUES (?, 10, '{"grossWithdrawnUsd":10,"modeledCostsUsd":0}', 'EXIT', NULL, ?)`,
    );
    db.transaction(() => {
      for (let index = 0; index < FINDING_COUNT; index += 1) {
        const id = `audit-ok-${String(index).padStart(4, "0")}`;
        const closedAt = now - 3_600_000 - index;
        insertPosition.run(id, closedAt);
        insertEvent.run(id, closedAt);
      }
    })();
  } finally {
    db.close();
  }
}

describe("prism audit-pnl --json large output", () => {
  it("writes the complete JSON document instead of truncating at a pipe buffer", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-audit-json-output-"));
    try {
      const dbPath = join(dir, "audit.db");
      seedAuditDb(dbPath);
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries({
        ...process.env,
        NO_COLOR: "1",
        HOME: dir,
        PRISM_CONFIG_DIR: join(dir, "config"),
        PRISM_DATA_DIR: join(dir, "data"),
        PRISM_LOGS_DIR: join(dir, "logs"),
        PRISM_INSTALL_DIR: join(dir, "install"),
        PRISM_VEC0_PATH: join(dir, "missing-vec0.so"),
      })) {
        if (value !== undefined) env[key] = value;
      }
      const result = Bun.spawnSync([process.execPath, CLI, "audit-pnl", "--db", dbPath, "--json"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      });
      const stdout = new TextDecoder().decode(result.stdout);
      const stderr = new TextDecoder().decode(result.stderr);
      expect(result.exitCode, stderr).toBe(0);
      expect(result.stdout.byteLength).toBeGreaterThan(65_536);
      // SAFETY: stdout is the CLI's own JSON audit envelope; JSON.parse returns a plain object.
      const audit = JSON.parse(stdout.trim()) as {
        counts: { ok: number };
        findings: unknown[];
      };
      expect(audit.counts.ok).toBe(FINDING_COUNT);
      expect(audit.findings).toHaveLength(FINDING_COUNT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
