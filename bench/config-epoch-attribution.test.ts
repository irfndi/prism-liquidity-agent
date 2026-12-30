import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  buildEpochAttributionReport,
  computeConfigEpochDiff,
  readConfigEpochs,
  recordConfigEpoch,
  renderEpochAttributionReport,
  type ConfigEpochAttribution,
  type ConfigEpochRecord,
  type ConfigKeyChange,
  type DeployEpochAttribution,
  type EpochAttributionAuditRow,
  type EpochAttributionMetrics,
  type EpochAttributionPositionRow,
  type EpochAttributionRowsInput,
  type EpochAttributionSqliteInput,
  type ExitTagBreakdownEntry,
  type RepeatLoserPoolEntry,
} from "../engine/config-epoch-attribution.js";
import type { DbApi } from "../engine/contracts/db.js";
import type { DeployEpochMarker } from "../engine/deploy-epochs.js";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const HOUR = 3_600_000;
const EPOCH2_START = T0 + 10 * HOUR;
const NOW = T0 + 24 * HOUR;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SECRET_VALUES = {
  WALLET_PRIVATE_KEY: "wallet-secret-value",
  HELIUS_API_KEY: "helius-secret-value",
  SOLANA_RPC_URL: "https://rpc.example/?api-key=secret-rpc",
  TELEGRAM_BOT_TOKEN: "telegram-secret-token",
  CLOUDFLARE_API_TOKEN: "cloudflare-secret-token",
} as const;

const FORBIDDEN_STRINGS = [...Object.keys(SECRET_VALUES), ...Object.values(SECRET_VALUES)];

function secretEntries() {
  return { ...SECRET_VALUES };
}

function runWithMemoryDb<T>(fn: (db: DbApi) => Effect.Effect<T, Error>): Promise<T> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      return yield* fn(db);
    }).pipe(Effect.provide(DbLive(":memory:"))),
  );
}

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-config-epoch-"));
  dirs.push(dir);
  return join(dir, "prism.db");
}

function deployMarker(
  epochId: string,
  startedAtMs: number,
  prismVersion = "0.31.2",
): DeployEpochMarker {
  return {
    epochId,
    prismVersion,
    gitSha: `abc1234${epochId}`,
    bundleSha: null,
    startedAtMs,
  };
}

function configRecordFor(input: {
  readonly epochId: string;
  readonly startedAtMs: number;
  readonly snapshot: Readonly<Record<string, string>>;
  readonly previousSnapshot: Readonly<Record<string, string>>;
  readonly parentEpochId: string | null;
}): ConfigEpochRecord {
  const diff = computeConfigEpochDiff(input.previousSnapshot, input.snapshot);
  return {
    epochId: input.epochId,
    configHash: diff.configHash,
    parentEpochId: input.parentEpochId,
    startedAtMs: input.startedAtMs,
    changedKeys: diff.changedKeys,
    diff: diff.diff,
    prismVersion: "0.31.2",
    snapshot: diff.snapshot,
  };
}

interface SeedPosition {
  readonly id: string;
  readonly pool: string;
  readonly closedAt: number;
  readonly realized: number | null;
  readonly fees: number;
}

interface SeedExitAudit {
  readonly positionId: string;
  readonly reasoning: string;
  readonly timestamp: number;
  readonly executed: number;
}

function seedAttributionDb(input: {
  readonly deployEpochs: ReadonlyArray<DeployEpochMarker>;
  readonly configEpochs: ReadonlyArray<ConfigEpochRecord>;
  readonly positions: ReadonlyArray<SeedPosition>;
  readonly auditRows: ReadonlyArray<SeedExitAudit>;
}): string {
  const dbPath = tempDbPath();
  const setup = createDatabase(dbPath);
  setup.close();
  const db = new Database(dbPath);
  try {
    const insertMetadata = db.query(
      "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
    );
    for (const marker of input.deployEpochs) {
      insertMetadata.run(
        `deploy_epoch:${marker.epochId}`,
        JSON.stringify(marker),
        marker.startedAtMs,
      );
    }
    for (const record of input.configEpochs) {
      insertMetadata.run(
        `config_epoch:${record.epochId}`,
        JSON.stringify(record),
        record.startedAtMs,
      );
    }
    const insertPosition = db.query(
      `INSERT INTO positions (position_id, pool_address, position_pubkey,
         token_x_symbol, token_y_symbol, deposited_usd, current_value_usd, timestamp,
         cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd, closed_at,
         realized_pnl_usd, realized_pnl_sol, entry_overhead_usd, entry_sol_price_usd,
         paper_exited_at)
       VALUES (?, ?, ?, 'SOL', 'TOKEN', 20, 20, ?, ?, 0, ?, ?, NULL, 0, NULL, NULL)`,
    );
    for (const position of input.positions) {
      insertPosition.run(
        position.id,
        position.pool,
        position.id,
        position.closedAt - HOUR,
        position.fees,
        position.closedAt,
        position.realized,
      );
    }
    const insertAudit = db.query(
      `INSERT INTO audit (id, timestamp, cycle_id, pool_address, action, confidence, reasoning,
         metrics_json, risk_result_json, executed, paper_trading, tx_signature, error,
         rule_ids_json, policy_version, position_id)
       VALUES (?, ?, 'cycle-1', 'pool', 'EXIT', 1, ?, NULL, NULL, ?, 0, NULL, NULL,
         NULL, NULL, ?)`,
    );
    input.auditRows.forEach((row, index) => {
      insertAudit.run(`audit-${index}`, row.timestamp, row.reasoning, row.executed, row.positionId);
    });
  } finally {
    db.close();
  }
  return dbPath;
}

describe("config epoch secret-safe diffing", () => {
  it("strips secret-shaped keys and never lets secret values enter hash, diff or persisted record", async () => {
    const previous = { SCAN_INTERVAL_MS: "60000", MIN_POOL_TVL_USD: "1000" };
    const current = {
      ...secretEntries(),
      SCAN_INTERVAL_MS: "30000",
      MIN_POOL_TVL_USD: "1000",
    };

    const diff = computeConfigEpochDiff(previous, current);
    expect(diff.changedKeys).toEqual(["SCAN_INTERVAL_MS"]);
    expect(diff.diff).toEqual([{ key: "SCAN_INTERVAL_MS", before: "60000", after: "30000" }]);
    expect(diff.configHash).toMatch(/^[0-9a-f]{64}$/);
    const serializedDiff = JSON.stringify(diff);
    for (const forbidden of FORBIDDEN_STRINGS) {
      expect(serializedDiff).not.toContain(forbidden);
    }

    // Changing ONLY a secret key cannot move the non-secret config hash.
    const baseline = computeConfigEpochDiff(previous, previous);
    const secretOnly = computeConfigEpochDiff(previous, {
      ...previous,
      ...secretEntries(),
    });
    expect(secretOnly.configHash).toBe(baseline.configHash);
    expect(secretOnly.diff).toEqual([]);
    expect(secretOnly.changedKeys).toEqual([]);

    // Key insertion order never changes the canonical hash or sorted diff.
    const reorderedCurrent = {
      MIN_POOL_TVL_USD: "1000",
      SCAN_INTERVAL_MS: "30000",
    };
    expect(computeConfigEpochDiff(previous, reorderedCurrent).configHash).toBe(diff.configHash);

    const persisted = await runWithMemoryDb((db) =>
      Effect.gen(function* () {
        const record = yield* recordConfigEpoch({
          db,
          snapshot: current,
          prismVersion: "0.31.2",
          now: T0,
        });
        const rows = yield* db.getMetadataByPrefix("config_epoch:");
        return { record, rows };
      }),
    );
    expect(persisted.record).not.toBeNull();
    expect(persisted.record?.changedKeys).toEqual(["MIN_POOL_TVL_USD", "SCAN_INTERVAL_MS"]);
    expect(persisted.record?.diff).toEqual([
      { key: "MIN_POOL_TVL_USD", before: null, after: "1000" },
      { key: "SCAN_INTERVAL_MS", before: null, after: "30000" },
    ]);
    expect(persisted.rows.size).toBe(1);
    const [entry] = [...persisted.rows.entries()];
    expect(entry?.[0]).toBe(`config_epoch:${persisted.record?.epochId}`);
    for (const forbidden of FORBIDDEN_STRINGS) {
      expect(entry?.[1] ?? "").not.toContain(forbidden);
    }
  });

  // oxlint-disable-next-line complexity -- assertion bundle over the persisted epoch sequence.
  it("is idempotent across identical restarts and records exact before/after on one-key change", async () => {
    const base = {
      SCAN_INTERVAL_MS: "60000",
      MIN_POOL_TVL_USD: "1000",
      CONFIDENCE_THRESHOLD: "0.7",
    };
    const outcome = await runWithMemoryDb((db) =>
      Effect.gen(function* () {
        const first = yield* recordConfigEpoch({
          db,
          snapshot: base,
          prismVersion: "0.31.2",
          now: T0,
        });
        const duplicate = yield* recordConfigEpoch({
          db,
          snapshot: { ...base },
          prismVersion: "0.31.2",
          now: T0 + 60_000,
        });
        const changed = yield* recordConfigEpoch({
          db,
          snapshot: { ...base, MIN_POOL_TVL_USD: "2500" },
          prismVersion: "0.31.2",
          now: T0 + 120_000,
        });
        const secretOnly = yield* recordConfigEpoch({
          db,
          snapshot: { ...base, MIN_POOL_TVL_USD: "2500", HELIUS_API_KEY: "changed-secret" },
          prismVersion: "0.31.2",
          now: T0 + 180_000,
        });
        const stored = yield* readConfigEpochs(db);
        const rows = yield* db.getMetadataByPrefix("config_epoch:");
        return { first, duplicate, changed, secretOnly, stored, rowCount: rows.size };
      }),
    );

    expect(outcome.first?.parentEpochId).toBeNull();
    expect(outcome.first?.epochId).toBe(`${T0}-${outcome.first?.configHash.slice(0, 8) ?? ""}`);
    expect(outcome.first?.changedKeys).toEqual([
      "CONFIDENCE_THRESHOLD",
      "MIN_POOL_TVL_USD",
      "SCAN_INTERVAL_MS",
    ]);
    expect(outcome.duplicate).toBeNull();
    expect(outcome.changed?.parentEpochId).toBe(outcome.first?.epochId);
    expect(outcome.changed?.changedKeys).toEqual(["MIN_POOL_TVL_USD"]);
    expect(outcome.changed?.diff).toEqual([
      { key: "MIN_POOL_TVL_USD", before: "1000", after: "2500" },
    ]);
    expect(outcome.secretOnly).toBeNull();
    expect(outcome.stored).toHaveLength(2);
    expect(outcome.rowCount).toBe(2);
    expect(outcome.stored.map((record) => record.epochId)).toEqual([
      outcome.first?.epochId,
      outcome.changed?.epochId,
    ]);
  });
});

function expectEpochOneMetrics(metrics: EpochAttributionMetrics | undefined): void {
  expect(metrics).toMatchObject({
    closedCount: 4,
    pricedCount: 3,
    unpricedCount: 1,
    wins: 3,
    winRatePct: 100,
  });
  expect(metrics?.netPnlUsd).toBeCloseTo(8, 8);
  expect(metrics?.grossFeesUsd).toBeCloseTo(10, 8);
  expect(metrics?.priceIlDragUsd).toBeCloseTo(-2, 8);
  expect(metrics?.feeRetentionPct).toBeCloseTo(80, 8);
  const expectedTags: ReadonlyArray<ExitTagBreakdownEntry> = [
    { tag: "ta-exhaustion", count: 2, wins: 2, netPnlUsd: 7, feesUsd: 9 },
    { tag: "tp-target", count: 1, wins: 1, netPnlUsd: 1, feesUsd: 1 },
    { tag: "volatility", count: 1, wins: 0, netPnlUsd: null, feesUsd: 0 },
  ];
  expect(metrics?.exitTagBreakdown).toEqual(expectedTags);
  expect(metrics?.repeatLoserPools).toEqual([]);
}

describe("epoch attribution report", () => {
  // oxlint-disable-next-line complexity -- end-to-end attribution assertion bundle (optional chains count as branches).
  it("attributes priced closes, fee retention, exit tags and repeat losers from a read-only SQLite DB", () => {
    const e1 = deployMarker("e1", T0);
    const e2 = deployMarker("e2", EPOCH2_START);
    const cfg1 = configRecordFor({
      epochId: "cfg-1",
      startedAtMs: T0,
      snapshot: { MIN_POOL_TVL_USD: "1000", TA_EXHAUSTION_ENABLED: "true" },
      previousSnapshot: {},
      parentEpochId: null,
    });
    const cfg2 = configRecordFor({
      epochId: "cfg-2",
      startedAtMs: EPOCH2_START,
      snapshot: { MIN_POOL_TVL_USD: "2500", TA_EXHAUSTION_ENABLED: "false" },
      previousSnapshot: cfg1.snapshot,
      parentEpochId: cfg1.epochId,
    });
    const dbPath = seedAttributionDb({
      deployEpochs: [e1, e2],
      configEpochs: [cfg1, cfg2],
      positions: [
        { id: "p1", pool: "PoolA111", closedAt: T0 + HOUR, realized: 4, fees: 5 },
        { id: "p2", pool: "PoolA111", closedAt: T0 + 2 * HOUR, realized: 3, fees: 4 },
        { id: "p3", pool: "PoolB111", closedAt: T0 + 3 * HOUR, realized: 1, fees: 1 },
        { id: "p4", pool: "PoolC111", closedAt: T0 + 4 * HOUR, realized: null, fees: 0.5 },
        { id: "p5", pool: "PoolD111", closedAt: EPOCH2_START + HOUR, realized: -2, fees: 0.5 },
        {
          id: "p6",
          pool: "PoolD111",
          closedAt: EPOCH2_START + 2 * HOUR,
          realized: -1.5,
          fees: 0.4,
        },
        { id: "p7", pool: "PoolE111", closedAt: EPOCH2_START + 3 * HOUR, realized: -3, fees: 0.6 },
        { id: "p8", pool: "PoolE111", closedAt: EPOCH2_START + 4 * HOUR, realized: -1, fees: 0.2 },
        {
          id: "p9",
          pool: "PoolF111",
          closedAt: EPOCH2_START + 5 * HOUR,
          realized: null,
          fees: 0.1,
        },
      ],
      auditRows: [
        // Rejected EXIT audit row first: the executed row must win.
        {
          positionId: "p1",
          reasoning: "[tp-target] rejected attempt",
          timestamp: T0 + HOUR - 1,
          executed: 0,
        },
        {
          positionId: "p1",
          reasoning: "[ta-exhaustion] RSI(2) 96.0 > 90 with upper",
          timestamp: T0 + HOUR,
          executed: 1,
        },
        {
          positionId: "p2",
          reasoning: "[ta-exhaustion] RSI(2) 95.0 > 90 with upper",
          timestamp: T0 + 2 * HOUR,
          executed: 1,
        },
        {
          positionId: "p3",
          reasoning: "[tp-target] Price reached target",
          timestamp: T0 + 3 * HOUR,
          executed: 1,
        },
        {
          positionId: "p4",
          reasoning: "[volatility] High volatility",
          timestamp: T0 + 4 * HOUR,
          executed: 1,
        },
        {
          positionId: "p5",
          reasoning: "[position-loss-cap] mark PnL -10%",
          timestamp: EPOCH2_START + HOUR,
          executed: 1,
        },
        {
          positionId: "p6",
          reasoning: "[position-loss-cap] mark PnL -12%",
          timestamp: EPOCH2_START + 2 * HOUR,
          executed: 1,
        },
        {
          positionId: "p7",
          reasoning: "[position-loss-cap] mark PnL -15%",
          timestamp: EPOCH2_START + 3 * HOUR,
          executed: 1,
        },
        {
          positionId: "p8",
          reasoning: "[position-loss-cap] mark PnL -8%",
          timestamp: EPOCH2_START + 4 * HOUR,
          executed: 1,
        },
        {
          positionId: "p9",
          reasoning: "[position-loss-cap] mark PnL -6%",
          timestamp: EPOCH2_START + 5 * HOUR,
          executed: 1,
        },
      ],
    });

    const sqliteInput: EpochAttributionSqliteInput = { dbPath, generatedAtMs: NOW };
    const report = buildEpochAttributionReport(sqliteInput);
    expect(report.deployEpochs).toHaveLength(2);
    expect(report.configEpochs).toHaveLength(2);
    const deployEpochs: ReadonlyArray<DeployEpochAttribution> = report.deployEpochs;
    const configEpochs: ReadonlyArray<ConfigEpochAttribution> = report.configEpochs;

    for (const epochs of [deployEpochs, configEpochs]) {
      expectEpochOneMetrics(epochs[0]);

      const second = epochs[1];
      expect(second?.closedCount).toBe(5);
      expect(second?.pricedCount).toBe(4);
      expect(second?.unpricedCount).toBe(1);
      expect(second?.wins).toBe(0);
      expect(second?.winRatePct).toBe(0);
      expect(second?.netPnlUsd).toBeCloseTo(-7.5, 8);
      expect(second?.grossFeesUsd).toBeCloseTo(1.7, 8);
      expect(second?.priceIlDragUsd).toBeCloseTo(-9.2, 8);
      expect(second?.feeRetentionPct).toBeCloseTo((100 * -7.5) / 1.7, 8);
      expect(second?.exitTagBreakdown).toEqual([
        { tag: "position-loss-cap", count: 5, wins: 0, netPnlUsd: -7.5, feesUsd: 1.7 },
      ]);
      const expectedLosers: ReadonlyArray<RepeatLoserPoolEntry> = [
        {
          poolAddress: "PoolE111",
          losingCloses: 2,
          closedCount: 2,
          netPnlUsd: -4,
          losingPnlUsd: -4,
          feesUsd: 0.8,
        },
        {
          poolAddress: "PoolD111",
          losingCloses: 2,
          closedCount: 2,
          netPnlUsd: -3.5,
          losingPnlUsd: -3.5,
          feesUsd: 0.9,
        },
      ];
      expect(second?.repeatLoserPools).toEqual(expectedLosers);
    }

    expect(deployEpochs[0]?.epochId).toBe("e1");
    expect(deployEpochs[1]?.gitSha).toBe("abc1234e2");
    expect(configEpochs[0]?.epochId).toBe("cfg-1");
    expect(configEpochs[1]?.parentEpochId).toBe("cfg-1");
    expect(configEpochs[1]?.changedKeys).toEqual(["MIN_POOL_TVL_USD", "TA_EXHAUSTION_ENABLED"]);
    const expectedDiff: ReadonlyArray<ConfigKeyChange> = [
      { key: "MIN_POOL_TVL_USD", before: "1000", after: "2500" },
      { key: "TA_EXHAUSTION_ENABLED", before: "true", after: "false" },
    ];
    expect(configEpochs[1]?.diff).toEqual(expectedDiff);

    const text = renderEpochAttributionReport(report);
    expect(text).toContain("Epoch attribution report (generated 2026-12-02T00:00:00.000Z)");
    expect(text).toContain("deploy epochs: 2 | config epochs: 2");
    expect(text).toContain("Deploy epochs:");
    expect(text).toContain("Config epochs:");
    expect(text).toContain("1. e1 [v0.31.2, abc1234e1]");
    expect(text).toContain("fee retention 80.0%");
    expect(text).toContain("ta-exhaustion: 2 (2W, net $7.00, fees $9.00)");
    expect(text).toContain("position-loss-cap: 5 (0W, net -$7.50, fees $1.70)");
    expect(text).toContain('MIN_POOL_TVL_USD: "1000" -> "2500"');
    expect(text.indexOf("PoolE111")).toBeLessThan(text.indexOf("PoolD111"));
    expect(text).not.toContain("undefined");
  });

  // oxlint-disable-next-line complexity -- assertion bundle covering every null metric and renderer fallback.
  it("keeps NULL realized PnL unpriced and renders n/a rather than a fabricated $0.00", () => {
    const positions: EpochAttributionPositionRow[] = [
      {
        positionId: "u1",
        poolAddress: "PoolU111",
        openedAtMs: T0,
        closedAtMs: T0 + HOUR,
        realizedPnlUsd: null,
        cumulativeFeesClaimedUsd: 0.5,
      },
    ];
    const auditRows: EpochAttributionAuditRow[] = [
      {
        positionId: "u1",
        action: "EXIT",
        reasoning: "[volatility] High volatility",
        timestamp: T0 + HOUR,
        executed: true,
      },
    ];
    const input: EpochAttributionRowsInput = {
      deployEpochs: [deployMarker("only-unpriced", T0)],
      configEpochs: [],
      positions,
      auditRows,
      generatedAtMs: NOW,
    };
    const report = buildEpochAttributionReport(input);
    const epoch = report.deployEpochs[0];
    expect(epoch?.closedCount).toBe(1);
    expect(epoch?.pricedCount).toBe(0);
    expect(epoch?.unpricedCount).toBe(1);
    expect(epoch?.wins).toBe(0);
    expect(epoch?.winRatePct).toBeNull();
    expect(epoch?.netPnlUsd).toBeNull();
    expect(epoch?.grossFeesUsd).toBe(0);
    expect(epoch?.priceIlDragUsd).toBeNull();
    expect(epoch?.feeRetentionPct).toBeNull();
    expect(epoch?.exitTagBreakdown).toEqual([
      { tag: "volatility", count: 1, wins: 0, netPnlUsd: null, feesUsd: 0 },
    ]);
    expect(epoch?.repeatLoserPools).toEqual([]);

    const text = renderEpochAttributionReport(report);
    expect(text).toContain("net PnL n/a");
    expect(text).toContain("price/IL drag n/a");
    expect(text).toContain("fee retention n/a");
    expect(text).toContain("win rate n/a");
    expect(text).not.toContain("net PnL $0.00");
  });
});
