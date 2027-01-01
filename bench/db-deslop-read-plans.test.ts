import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "../engine/db.js";
import { createCandidateOpsStore } from "../engine/db/candidates-and-ops.js";
import { metadataPrefixRange } from "../engine/db/context.js";
import { createProposalStore } from "../engine/db/proposals.js";
import { createSnapshotStore } from "../engine/db/snapshots.js";
import type { PoolSnapshot } from "../engine/types.js";
import { makeBinArray } from "./helpers.js";

let tmpDir: string;
let dbPath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "prism-db-deslop-"));
  dbPath = join(tmpDir, "prism.db");
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function run<T, E>(effect: Effect.Effect<T, E>): T {
  return Effect.runSync(effect);
}

function plan(db: Database, sql: string, ...params: Array<string | number | null>): string {
  // SAFETY: EXPLAIN QUERY PLAN rows always carry a string `detail` field.
  return (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join(" | ");
}

const contractError = (input: { entity: string; field: string; value: string }) =>
  new Error(`${input.entity}.${input.field}=${input.value}`);

const SYSTEM_ONE_DAILY_STATS_SQL = `WITH reservations AS (
     SELECT r.request_id AS rid, r.estimated_cost_usd AS cost
     FROM systemone_budget_reservations r
     WHERE r.reserved_at_ms >= ? AND EXISTS (
       SELECT 1 FROM systemone_verdicts fv
       WHERE fv.request_id = r.request_id AND LOWER(fv.provider) = ?
     )
   ),
   verdicts AS (
     SELECT COALESCE(request_id, 'verdict:' || id) AS rid,
            estimated_cost_usd AS cost
     FROM systemone_verdicts
     WHERE COALESCE(budget_reserved_at_ms, timestamp) >= ?
       AND from_cache = 0 AND provider_attempted = 1 AND LOWER(provider) = ?
       AND (request_id IS NULL OR request_id NOT IN (SELECT rid FROM reservations))
   )
   SELECT COUNT(DISTINCT rid) AS calls, COALESCE(SUM(cost), 0) AS spend
   FROM (
     SELECT * FROM reservations
     UNION ALL
     SELECT * FROM verdicts
   )`;

function makeSnapshot(overrides: Partial<PoolSnapshot> = {}): PoolSnapshot {
  return {
    poolAddress: "DeslopPool111111111111111111111111111111111111",
    timestamp: 1_800_000_000_000,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 60,
    currentPrice: 150,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: makeBinArray(5000),
    statsSource: "datapi",
    ...overrides,
  };
}

describe("ledger read indexes (migration v71)", () => {
  it("creates the additive indexes on a fresh database", () => {
    const db = createDatabase(dbPath);
    try {
      // SAFETY: sqlite_schema rows always carry a string `name` column.
      const names = (
        db.query("SELECT name FROM sqlite_schema WHERE type = 'index'").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "idx_systemone_verdicts_request",
          "idx_systemone_verdicts_effective_ts",
          "idx_fee_claims_unreported",
          "idx_settlement_jobs_ledger_list",
        ]),
      );
    } finally {
      db.close();
    }
  });

  it("turns the daily-stats verdict scan into index seeks", () => {
    const db = createDatabase(dbPath);
    try {
      const details = plan(db, SYSTEM_ONE_DAILY_STATS_SQL, 0, "openai", 0, "openai");
      expect(details).toContain("idx_systemone_verdicts_request");
      expect(details).toContain("idx_systemone_verdicts_effective_ts");
      expect(details).not.toMatch(/\bSCAN fv\b/);
      expect(details).not.toContain("SCAN systemone_verdicts");
    } finally {
      db.close();
    }
  });

  it("seeks the unreported fee-claim arm and the settlement ledger list", () => {
    const db = createDatabase(dbPath);
    try {
      const feeClaims = plan(
        db,
        "SELECT id, pool_address FROM fee_claims WHERE reported_to_api = 0 ORDER BY created_at ASC",
      );
      expect(feeClaims).toContain("idx_fee_claims_unreported");
      expect(feeClaims).not.toContain("TEMP B-TREE");

      const settlementList = plan(
        db,
        "SELECT * FROM settlement_jobs WHERE wallet_address = ? AND agent_instance_id = ? ORDER BY created_at ASC, id ASC",
        "wallet",
        "agent",
      );
      expect(settlementList).toContain("idx_settlement_jobs_ledger_list");
      expect(settlementList).not.toContain("TEMP B-TREE");
      expect(settlementList).not.toMatch(/\bSCAN settlement_jobs\b/);
    } finally {
      db.close();
    }
  });
});

describe("metadata prefix range", () => {
  it("matches the LIKE predicate and seeks the key index", () => {
    const db = createDatabase(dbPath);
    try {
      const insert = db.prepare("INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, 1)");
      const keys: Array<[string, string]> = [
        ["proposal_agent:p1", "cli"],
        ["proposal_agent:p2", "mcp"],
        ["proposal_agent_extra:decoy", "no"],
        ["proposal_preview:p1", "{}"],
        ["agent:p1", "other"],
      ];
      for (const [key, value] of keys) insert.run(key, value);

      const { lower, upper } = metadataPrefixRange("proposal_agent:");
      // SAFETY: the query selects the two TEXT columns the row type names.
      const ranged = (
        db
          .query("SELECT key, value FROM metadata WHERE key >= ? AND key < ? ORDER BY key")
          .all(lower, upper) as Array<{ key: string; value: string }>
      ).map((row) => [row.key, row.value]);
      // SAFETY: the query selects the two TEXT columns the row type names.
      const liked = (
        db
          .query("SELECT key, value FROM metadata WHERE key LIKE ? ORDER BY key")
          .all("proposal_agent:%") as Array<{ key: string; value: string }>
      ).map((row) => [row.key, row.value]);
      expect(ranged).toEqual(liked);
      expect(ranged.map(([key]) => key)).toEqual(["proposal_agent:p1", "proposal_agent:p2"]);

      const store = createCandidateOpsStore(db, contractError);
      const read = store.getMetadataByPrefix;
      if (read === undefined) throw new Error("missing getMetadataByPrefix");
      const byPrefix = run(read("proposal_agent:"));
      expect([...byPrefix.entries()].sort(([a], [b]) => a.localeCompare(b))).toEqual([
        ["proposal_agent:p1", "cli"],
        ["proposal_agent:p2", "mcp"],
      ]);

      const details = plan(
        db,
        "SELECT key, value FROM metadata WHERE key >= ? AND key < ?",
        lower,
        upper,
      );
      expect(details).toContain("SEARCH metadata USING INDEX");
      expect(details).not.toMatch(/\bSCAN metadata\b/);
    } finally {
      db.close();
    }
  });

  it("cleans orphan proposal metadata with the same rows a LIKE scan would drop", () => {
    const db = createDatabase(dbPath);
    try {
      const store = createProposalStore(db);
      const now = 1_800_000_000_000;
      const insert = store.insertProposal;
      if (insert === undefined) throw new Error("missing insertProposal");
      const enqueued = run(
        insert(
          {
            proposalId: "p-keep",
            source: "cli",
            action: "ENTER",
            poolAddress: "pool-1",
            confidence: 0.8,
            positionSizeUsd: 100,
            reasoning: "test",
            proposedAt: now,
            expiresAt: now + 1_800_000,
            status: "pending",
          },
          10,
        ),
      );
      expect(enqueued.status).toBe("enqueued");

      const insertMeta = db.prepare(
        "INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, 1)",
      );
      insertMeta.run("proposal_agent:p-keep", "cli");
      insertMeta.run("proposal_preview:p-keep", "{}");
      insertMeta.run("proposal_agent:p-orphan", "cli");
      insertMeta.run("proposal_preview:p-orphan", "{}");
      insertMeta.run("proposal_agent_extra:decoy", "keep");

      // SAFETY: the query selects the TEXT `key` column the row type names.
      const before = (
        db
          .query("SELECT key FROM metadata WHERE key LIKE 'proposal_agent%' ORDER BY key")
          .all() as Array<{
          key: string;
        }>
      ).map((row) => row.key);
      expect(before).toContain("proposal_agent:p-orphan");

      const prune = store.pruneProposals;
      if (prune === undefined) throw new Error("missing pruneProposals");
      run(prune(now, 1_800_000));

      // SAFETY: the query selects the TEXT `key` column the row type names.
      const after = (
        db
          .query("SELECT key FROM metadata WHERE key LIKE 'proposal_%' ORDER BY key")
          .all() as Array<{
          key: string;
        }>
      ).map((row) => row.key);
      expect(after).toEqual([
        "proposal_agent:p-keep",
        "proposal_agent_extra:decoy",
        "proposal_preview:p-keep",
      ]);
    } finally {
      db.close();
    }
  });
});

describe("snapshot upsert replaces in place", () => {
  it("keeps the row id and updates the conflicting snapshot", () => {
    const db = createDatabase(dbPath);
    try {
      const store = createSnapshotStore(db);
      const save = store.saveSnapshot;
      if (save === undefined) throw new Error("missing saveSnapshot");
      const snapshot = makeSnapshot();
      run(save(snapshot));
      // SAFETY: the query projects the INTEGER `id` and REAL `tvl_usd` columns.
      const first = db.query("SELECT id, tvl_usd FROM pool_snapshots").get() as {
        id: number;
        tvl_usd: number;
      };
      expect(first.tvl_usd).toBe(100_000);

      run(save(makeSnapshot({ tvlUsd: 250_000 })));
      // SAFETY: the query projects the INTEGER `id` and REAL `tvl_usd` columns.
      const rows = db.query("SELECT id, tvl_usd FROM pool_snapshots").all() as Array<{
        id: number;
        tvl_usd: number;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({ id: first.id, tvl_usd: 250_000 });
    } finally {
      db.close();
    }
  });
});
