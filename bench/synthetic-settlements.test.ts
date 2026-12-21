import { afterEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readSyntheticSettlementSummary } from "../engine/synthetic-settlements.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800 * DAY_MS;
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempDb(seed: (db: Database) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-synthetic-settlement-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "prism.db");
  const db = new Database(dbPath);
  seed(db);
  db.close();
  return dbPath;
}

function seedSettlementTables(db: Database): void {
  db.exec(`
    CREATE TABLE settlement_jobs (
      position_id TEXT, status TEXT, output_usd REAL, execution_cost_usd REAL,
      created_at INTEGER
    );
    CREATE TABLE execution_operations (
      operation_type TEXT, status TEXT, created_at INTEGER
    );
  `);
}

describe("synthetic settlement recovery summary", () => {
  it("splits rollback and orphan recovery, counting only confirmed money fields", () => {
    const dbPath = makeTempDb((db) => {
      seedSettlementTables(db);
      db.exec(`
        INSERT INTO settlement_jobs VALUES
          ('rollback:entry-1', 'confirmed', 25, 0.25, ${NOW - DAY_MS}),
          ('rollback:entry-2', 'pending', NULL, NULL, ${NOW - DAY_MS}),
          ('orphan:abc', 'confirmed', 10.5, 0.1, ${NOW - DAY_MS}),
          ('live-position', 'confirmed', 999, 99, ${NOW - DAY_MS});
        INSERT INTO execution_operations VALUES
          ('rollback', 'failed', ${NOW - DAY_MS}),
          ('rollback', 'failed', ${NOW - DAY_MS}),
          ('rollback', 'retryable', ${NOW - DAY_MS}),
          ('rollback', 'confirmed', ${NOW - DAY_MS}),
          ('entry', 'failed', ${NOW - DAY_MS});
      `);
    });
    const summary = readSyntheticSettlementSummary(dbPath, { all: true, now: NOW });
    expect(summary.rollback).toEqual({
      totalJobs: 2,
      confirmedJobs: 1,
      outputUsd: 25,
      spreadUsd: 0.25,
    });
    expect(summary.orphan).toEqual({
      totalJobs: 1,
      confirmedJobs: 1,
      outputUsd: 10.5,
      spreadUsd: 0.1,
    });
    expect(summary.totalJobs).toBe(3);
    expect(summary.confirmedJobs).toBe(2);
    expect(summary.outputUsd).toBeCloseTo(35.5, 10);
    expect(summary.spreadUsd).toBeCloseTo(0.35, 10);
    expect(summary.rollbackOperations).toEqual({ total: 4, failed: 2, retryable: 1 });
  });

  it("applies the trailing window and includes all-history when requested", () => {
    const dbPath = makeTempDb((db) => {
      seedSettlementTables(db);
      db.exec(`
        INSERT INTO settlement_jobs VALUES
          ('rollback:new', 'confirmed', 25, 0.3, ${NOW - DAY_MS}),
          ('orphan:new', 'confirmed', 10, 0.1, ${NOW - DAY_MS}),
          ('rollback:old', 'confirmed', 100, 5, ${NOW - 40 * DAY_MS}),
          ('rollback:pending', 'pending', NULL, NULL, ${NOW - DAY_MS});
        INSERT INTO execution_operations VALUES
          ('rollback', 'failed', ${NOW - DAY_MS}),
          ('rollback', 'retryable', ${NOW - 40 * DAY_MS}),
          ('entry', 'failed', ${NOW - DAY_MS});
      `);
    });
    const windowed = readSyntheticSettlementSummary(dbPath, { windowDays: 30, now: NOW });
    expect(windowed.rollback).toEqual({
      totalJobs: 2,
      confirmedJobs: 1,
      outputUsd: 25,
      spreadUsd: 0.3,
    });
    expect(windowed.orphan.totalJobs).toBe(1);
    expect(windowed.rollbackOperations).toEqual({ total: 1, failed: 1, retryable: 0 });

    const all = readSyntheticSettlementSummary(dbPath, { all: true, now: NOW });
    expect(all.rollback.totalJobs).toBe(3);
    expect(all.rollback.outputUsd).toBe(125);
    expect(all.rollback.spreadUsd).toBeCloseTo(5.3, 10);
    expect(all.rollbackOperations).toEqual({ total: 2, failed: 1, retryable: 1 });
  });

  it("returns an empty summary when settlement_jobs or execution_operations are absent", () => {
    const noTables = makeTempDb(() => {});
    expect(readSyntheticSettlementSummary(noTables, { all: true }).totalJobs).toBe(0);

    const noOperations = makeTempDb((db) => {
      db.exec(
        "CREATE TABLE settlement_jobs (position_id TEXT, status TEXT, output_usd REAL, execution_cost_usd REAL, created_at INTEGER)",
      );
      db.exec("INSERT INTO settlement_jobs VALUES ('rollback:x', 'confirmed', 3, 0.05, 1)");
    });
    const summary = readSyntheticSettlementSummary(noOperations, { all: true });
    expect(summary.rollback.confirmedJobs).toBe(1);
    expect(summary.rollbackOperations.total).toBe(0);
  });

  it("throws on a missing database path", () => {
    expect(() => readSyntheticSettlementSummary("/nonexistent/prism.db")).toThrow(
      "Database not found",
    );
  });
});
