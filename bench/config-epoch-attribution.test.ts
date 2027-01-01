import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildEpochAttributionReport,
  EpochAttributionReadError,
  renderEpochAttributionReport,
  type ConfigEpochAttribution,
  type ConfigEpochChange,
  type DeployEpochAttribution,
  type EpochAttributionAuditRow,
  type EpochAttributionMetrics,
  type EpochAttributionPositionRow,
  type EpochAttributionRowsInput,
  type EpochAttributionSqliteInput,
  type ExitTagBreakdownEntry,
  type RepeatLoserPoolEntry,
} from "../engine/config-epoch-attribution.js";
import type { ConfigHistoryEvent } from "../engine/config-history.js";
import type { DeployEpochMarker } from "../engine/deploy-epochs.js";
import { createDatabase } from "../engine/db.js";

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const HOUR = 3_600_000;
const EPOCH2_START = T0 + 10 * HOUR;
const NOW = T0 + 24 * HOUR;
const CLI = join(import.meta.dirname, "..", "cli", "index.ts");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Low-entropy programmatic builders only: no literal credential-shaped strings.
const SYNTHETIC_SK = ["sk", "-", "a".repeat(24)].join("");
const SYNTHETIC_WEBHOOK = [
  "https://discord.com/api/",
  "webhooks/",
  "1".repeat(12),
  "/",
  "a".repeat(16),
].join("");
const SYNTHETIC_WS = ["wss://rpc.example/v2/", "a".repeat(24)].join("");
const SYNTHETIC_PASS = ["password", "=", "hunter2"].join("");
const SYNTHETIC_BLOB = "12".repeat(44);
const SYNTHETIC_RPC_URL = [
  "https://rpc.example/?",
  ["api", "key"].join("-"),
  "=",
  ["secret", "rpc"].join("-"),
].join("");

function tempDirPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-config-epoch-dir-"));
  dirs.push(dir);
  return dir;
}

function tempDbPath(): string {
  const dir = tempDirPath();
  return join(dir, "prism.db");
}

function configHistoryEvent(input: {
  readonly id: string;
  readonly appliedAt: number | null;
  readonly configHash: string;
  readonly timestamp?: number;
  readonly prismVersion?: string;
  readonly configVersion?: number;
  readonly source?: string;
  readonly label?: string | null;
  readonly changes?: ReadonlyArray<ConfigEpochChange>;
  readonly snapshot?: Readonly<Record<string, string>>;
}): ConfigHistoryEvent {
  return {
    id: input.id,
    timestamp: input.timestamp ?? T0,
    appliedAt: input.appliedAt,
    prismVersion: input.prismVersion ?? "0.31.2",
    configVersion: input.configVersion ?? 2,
    configHash: input.configHash,
    source: input.source ?? "manual-edit",
    label: input.label ?? null,
    changes: input.changes ?? [],
    snapshot: input.snapshot ?? {},
  };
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

interface SeedPosition {
  readonly id: string;
  readonly pool: string;
  readonly closedAt: number | null;
  readonly paperExitedAt?: number | null;
  readonly realized: number | null;
  readonly fees: number;
}

interface SeedAudit {
  readonly positionId: string;
  readonly reasoning: string;
  readonly timestamp: number;
  readonly executed: number;
}

interface SeedDbInput {
  readonly deployEpochs?: ReadonlyArray<DeployEpochMarker>;
  readonly configHistory?: ReadonlyArray<ConfigHistoryEvent>;
  readonly rawConfigHistory?: ReadonlyArray<{ readonly key: string; readonly raw: string }>;
  readonly positions?: ReadonlyArray<SeedPosition>;
  readonly auditRows?: ReadonlyArray<SeedAudit>;
}

function seedMetadataRows(db: Database, input: SeedDbInput): void {
  const insertMetadata = db.query(
    "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
  );
  for (const marker of input.deployEpochs ?? []) {
    insertMetadata.run(
      `deploy_epoch:${marker.epochId}`,
      JSON.stringify(marker),
      marker.startedAtMs,
    );
  }
  for (const event of input.configHistory ?? []) {
    insertMetadata.run(`config_history:${event.id}`, JSON.stringify(event), event.timestamp);
  }
  for (const raw of input.rawConfigHistory ?? []) {
    insertMetadata.run(raw.key, raw.raw, T0);
  }
}

function seedPositionRows(db: Database, positions: ReadonlyArray<SeedPosition>): void {
  const insertPosition = db.query(
    `INSERT INTO positions (position_id, pool_address, position_pubkey,
       token_x_symbol, token_y_symbol, deposited_usd, current_value_usd, timestamp,
       cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd, closed_at,
       realized_pnl_usd, realized_pnl_sol, entry_overhead_usd, entry_sol_price_usd,
       paper_exited_at)
     VALUES (?, ?, ?, 'SOL', 'TOKEN', 20, 20, ?, ?, 0, ?, ?, NULL, 0, NULL, ?)`,
  );
  for (const position of positions) {
    insertPosition.run(
      position.id,
      position.pool,
      position.id,
      position.closedAt ?? position.paperExitedAt ?? T0,
      position.fees,
      position.closedAt,
      position.realized,
      position.paperExitedAt ?? null,
    );
  }
}

function seedAuditRows(db: Database, auditRows: ReadonlyArray<SeedAudit>): void {
  const insertAudit = db.query(
    `INSERT INTO audit (id, timestamp, cycle_id, pool_address, action, confidence, reasoning,
       metrics_json, risk_result_json, executed, paper_trading, tx_signature, error,
       rule_ids_json, policy_version, position_id)
     VALUES (?, ?, 'cycle-1', 'pool', 'EXIT', 1, ?, NULL, NULL, ?, 0, NULL, NULL,
       NULL, NULL, ?)`,
  );
  auditRows.forEach((row, index) => {
    insertAudit.run(`audit-${index}`, row.timestamp, row.reasoning, row.executed, row.positionId);
  });
}

function seedDb(input: SeedDbInput): string {
  const dbPath = tempDbPath();
  const setup = createDatabase(dbPath);
  setup.close();
  const db = new Database(dbPath);
  try {
    seedMetadataRows(db, input);
    seedPositionRows(db, input.positions ?? []);
    seedAuditRows(db, input.auditRows ?? []);
  } finally {
    db.close();
  }
  return dbPath;
}

function explainQueryPlan(
  dbPath: string,
  sql: string,
  params: ReadonlyArray<string | number> = [],
): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    // SAFETY: EXPLAIN QUERY PLAN rows always carry a TEXT detail column.
    const rows = db.query(sql).all(...params) as Array<{ detail: string }>;
    return rows.map((row) => row.detail).join("\n");
  } finally {
    db.close();
  }
}

function captureReadError(dbPath: string): EpochAttributionReadError {
  try {
    buildEpochAttributionReport({ kind: "sqlite", dbPath });
  } catch (error) {
    if (error instanceof EpochAttributionReadError) return error;
    throw error;
  }
  throw new Error("expected EpochAttributionReadError");
}

describe("config epoch derivation from config_history", () => {
  it("folds consecutive applied events with identical configHash and ignores pending/invalid events", () => {
    const h1 = "1".repeat(64);
    const h2 = "2".repeat(64);
    const h3 = "3".repeat(64);
    const events: ConfigHistoryEvent[] = [
      configHistoryEvent({
        id: "pending",
        appliedAt: null,
        configHash: h2,
        changes: [{ key: "MIN_POOL_TVL_USD", from: "1000", to: "9999" }],
      }),
      configHistoryEvent({
        id: "e1",
        appliedAt: T0,
        configHash: h1,
        source: "baseline",
        label: "initial config snapshot",
        changes: [{ key: "MIN_POOL_TVL_USD", from: null, to: "1000" }],
        snapshot: { MIN_POOL_TVL_USD: "1000" },
      }),
      configHistoryEvent({
        id: "e3",
        appliedAt: T0 + 3 * HOUR,
        configHash: h2,
        source: "startup",
        prismVersion: "0.32.0",
        label: "0.31.2 -> 0.32.0",
      }),
      configHistoryEvent({
        id: "e2",
        appliedAt: T0 + 2 * HOUR,
        configHash: h2,
        source: "manual-edit",
        label: "manual",
        changes: [{ key: "MIN_POOL_TVL_USD", from: "1000", to: "2500" }],
        snapshot: { MIN_POOL_TVL_USD: "2500" },
      }),
      configHistoryEvent({
        id: "e4",
        appliedAt: T0 + 5 * HOUR,
        configHash: h3,
        source: "config-set",
        label: "MIN_POOL_TVL_USD",
        changes: [{ key: "MIN_POOL_TVL_USD", from: "2500", to: "3000" }],
        snapshot: { MIN_POOL_TVL_USD: "3000" },
      }),
      configHistoryEvent({
        id: "bad-nan",
        appliedAt: Number.NaN,
        configHash: "4".repeat(64),
      }),
      configHistoryEvent({
        id: "bad-range",
        appliedAt: 8.64e15 + 1,
        configHash: "5".repeat(64),
      }),
    ];

    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [],
      configHistoryEvents: events,
      positions: [],
      auditRows: [],
      generatedAtMs: NOW,
    });

    expect(report.configEpochs).toHaveLength(3);
    expect(report.configEpochs.map((epoch) => epoch.epochId)).toEqual(["e1", "e2", "e4"]);
    expect(report.configEpochs.map((epoch) => epoch.startedAtMs)).toEqual([
      T0,
      T0 + 2 * HOUR,
      T0 + 5 * HOUR,
    ]);
    expect(report.configEpochs.map((epoch) => epoch.endedAtMs)).toEqual([
      T0 + 2 * HOUR,
      T0 + 5 * HOUR,
      null,
    ]);

    const folded = report.configEpochs[1];
    expect(folded?.prismVersion).toBe("0.31.2");
    expect(folded?.source).toBe("manual-edit");
    expect(folded?.label).toBe("manual");
    expect(folded?.configHash).toBe(h2);
    expect(folded?.changes).toEqual([{ key: "MIN_POOL_TVL_USD", from: "1000", to: "2500" }]);
    expect(folded?.snapshot).toEqual({ MIN_POOL_TVL_USD: "2500" });

    const text = renderEpochAttributionReport(report);
    expect(text).toContain('MIN_POOL_TVL_USD: "1000" -> "2500"');
    expect(text).toContain("source manual-edit");
    expect(text).toContain('label "manual"');
  });

  it("drops a pending snapshot superseded by a hot-reload applied before the restart", () => {
    const hA = "a".repeat(64);
    const hB = "b".repeat(64);
    const hC = "c".repeat(64);
    const t1 = T0 + HOUR;
    const t2 = T0 + 2 * HOUR;
    const t3 = T0 + 3 * HOUR;
    const events: ConfigHistoryEvent[] = [
      configHistoryEvent({
        id: "baseline-a",
        timestamp: T0,
        appliedAt: T0,
        configHash: hA,
        source: "baseline",
        changes: [{ key: "SCAN_INTERVAL_MS", from: null, to: "60000" }],
        snapshot: { SCAN_INTERVAL_MS: "60000" },
      }),
      configHistoryEvent({
        id: "pending-b",
        timestamp: t1,
        appliedAt: t3,
        configHash: hB,
        source: "config-set",
        changes: [{ key: "SCAN_INTERVAL_MS", from: "60000", to: "45000" }],
        snapshot: { SCAN_INTERVAL_MS: "45000" },
      }),
      configHistoryEvent({
        id: "hot-c",
        timestamp: t2,
        appliedAt: t2,
        configHash: hC,
        source: "hot-reload",
        changes: [{ key: "SCAN_INTERVAL_MS", from: "60000", to: "30000" }],
        snapshot: { SCAN_INTERVAL_MS: "30000" },
      }),
    ];

    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [],
      configHistoryEvents: events,
      positions: [
        {
          positionId: "post-restart",
          poolAddress: "PoolA111",
          closedAtMs: t3 + 1000,
          realizedPnlUsd: 3,
          cumulativeFeesClaimedUsd: 1,
        },
      ],
      auditRows: [],
      generatedAtMs: NOW,
    });

    expect(report.configEpochs.map((epoch) => epoch.epochId)).toEqual(["baseline-a", "hot-c"]);
    expect(report.configEpochs.some((epoch) => epoch.epochId === "pending-b")).toBe(false);
    const activeEpoch = report.configEpochs[1];
    expect(activeEpoch?.startedAtMs).toBe(t2);
    expect(activeEpoch?.closedCount).toBe(1);
    expect(activeEpoch?.netPnlUsd).toBeCloseTo(3, 8);
  });

  it("collapses multiple pending edits applied on one restart into one epoch with the full diff", () => {
    const hA = "a".repeat(64);
    const hB = "b".repeat(64);
    const hC = "c".repeat(64);
    const t1 = T0 + HOUR;
    const t2 = T0 + 2 * HOUR;
    const t3 = T0 + 3 * HOUR;
    const events: ConfigHistoryEvent[] = [
      configHistoryEvent({
        id: "baseline-a",
        timestamp: T0,
        appliedAt: T0,
        configHash: hA,
        source: "baseline",
        changes: [
          { key: "MIN_POOL_TVL_USD", from: null, to: "1000" },
          { key: "SCAN_INTERVAL_MS", from: null, to: "60000" },
        ],
        snapshot: { MIN_POOL_TVL_USD: "1000", SCAN_INTERVAL_MS: "60000" },
      }),
      configHistoryEvent({
        id: "edit-b",
        timestamp: t1,
        appliedAt: t3,
        configHash: hB,
        source: "config-set",
        changes: [{ key: "SCAN_INTERVAL_MS", from: "60000", to: "30000" }],
        snapshot: { MIN_POOL_TVL_USD: "1000", SCAN_INTERVAL_MS: "30000" },
      }),
      configHistoryEvent({
        id: "edit-c",
        timestamp: t2,
        appliedAt: t3,
        configHash: hC,
        source: "config-set",
        changes: [{ key: "MIN_POOL_TVL_USD", from: "1000", to: "2500" }],
        snapshot: { MIN_POOL_TVL_USD: "2500", SCAN_INTERVAL_MS: "30000" },
      }),
    ];

    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [],
      configHistoryEvents: events,
      positions: [],
      auditRows: [],
      generatedAtMs: NOW,
    });

    expect(report.configEpochs.map((epoch) => epoch.epochId)).toEqual(["baseline-a", "edit-c"]);
    expect(report.configEpochs.map((epoch) => epoch.startedAtMs)).toEqual([T0, t3]);
    expect(report.configEpochs.map((epoch) => epoch.endedAtMs)).toEqual([t3, null]);
    expect(report.configEpochs[1]?.changes).toEqual([
      { key: "MIN_POOL_TVL_USD", from: "1000", to: "2500" },
      { key: "SCAN_INTERVAL_MS", from: "60000", to: "30000" },
    ]);
  });

  it("folds an edit and revert to the original configHash before a single restart", () => {
    const hA = "a".repeat(64);
    const hB = "b".repeat(64);
    const t1 = T0 + HOUR;
    const t2 = T0 + 2 * HOUR;
    const t3 = T0 + 3 * HOUR;
    const originalSnapshot = { MIN_POOL_TVL_USD: "1000" };
    const events: ConfigHistoryEvent[] = [
      configHistoryEvent({
        id: "baseline-a",
        timestamp: T0,
        appliedAt: T0,
        configHash: hA,
        source: "baseline",
        changes: [{ key: "MIN_POOL_TVL_USD", from: null, to: "1000" }],
        snapshot: originalSnapshot,
      }),
      configHistoryEvent({
        id: "edit-b",
        timestamp: t1,
        appliedAt: t3,
        configHash: hB,
        source: "config-set",
        changes: [{ key: "MIN_POOL_TVL_USD", from: "1000", to: "2500" }],
        snapshot: { MIN_POOL_TVL_USD: "2500" },
      }),
      configHistoryEvent({
        id: "revert-a2",
        timestamp: t2,
        appliedAt: t3,
        configHash: hA,
        source: "config-set",
        changes: [{ key: "MIN_POOL_TVL_USD", from: "2500", to: "1000" }],
        snapshot: originalSnapshot,
      }),
    ];

    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [],
      configHistoryEvents: events,
      positions: [],
      auditRows: [],
      generatedAtMs: NOW,
    });

    expect(report.configEpochs).toHaveLength(1);
    expect(report.configEpochs[0]?.epochId).toBe("baseline-a");
    expect(report.configEpochs[0]?.startedAtMs).toBe(T0);
  });

  // oxlint-disable-next-line complexity -- assertion bundle over scrubbed changes, snapshot, label and sqlite read.
  it("re-scrubs config_history changes, snapshot values, and labels on read and strips secret/env-only keys", () => {
    const secretValues = {
      WALLET_PRIVATE_KEY: ["wallet", "secret", "value"].join("-"),
      HELIUS_API_KEY: ["helius", "secret", "value"].join("-"),
      SOLANA_RPC_URL: SYNTHETIC_RPC_URL,
      TELEGRAM_BOT_TOKEN: ["telegram", "secret", "token"].join("-"),
    };
    const envOnly = {
      CLOUDFLARE_ACCOUNT_ID: ["cf", "account", "value"].join("-"),
      PRISM_CONFIG_DIR: "/home/user/.config/prism",
      TELEGRAM_CHAT_ID: "123456789",
    };
    const rawEvent = configHistoryEvent({
      id: "legacy",
      appliedAt: T0,
      configHash: "a".repeat(64),
      source: "manual-edit",
      label: `profile ${SYNTHETIC_WS}`,
      changes: [
        { key: "HELIUS_API_KEY", from: "old", to: "new" },
        { key: "CLOUDFLARE_ACCOUNT_ID", from: null, to: envOnly.CLOUDFLARE_ACCOUNT_ID },
        { key: "SCAN_INTERVAL_MS", from: "60000", to: "30000" },
        { key: "CUSTOM_NOTE", from: null, to: SYNTHETIC_SK },
        { key: "CUSTOM_WS", from: null, to: SYNTHETIC_WS },
        { key: "CUSTOM_WEBHOOK", from: null, to: SYNTHETIC_WEBHOOK },
        { key: "CUSTOM_PASS", from: null, to: SYNTHETIC_PASS },
        { key: "CUSTOM_BLOB", from: null, to: SYNTHETIC_BLOB },
      ],
      snapshot: {
        ...secretValues,
        ...envOnly,
        SCAN_INTERVAL_MS: "30000",
        CUSTOM_NOTE: SYNTHETIC_SK,
        CUSTOM_WS: SYNTHETIC_WS,
        CUSTOM_WEBHOOK: SYNTHETIC_WEBHOOK,
        CUSTOM_PASS: SYNTHETIC_PASS,
        CUSTOM_BLOB: SYNTHETIC_BLOB,
      },
    });
    const forbiddenFragments = [
      ...Object.values(secretValues),
      ...Object.values(envOnly),
      SYNTHETIC_SK,
      SYNTHETIC_WS,
      SYNTHETIC_WEBHOOK,
      SYNTHETIC_PASS,
      SYNTHETIC_BLOB,
      "rpc.example",
      "discord.com",
      "hunter2",
    ];

    const rowsReport = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [],
      configHistoryEvents: [rawEvent],
      positions: [],
      auditRows: [],
      generatedAtMs: NOW,
    });
    const rowsEpoch = rowsReport.configEpochs[0];
    expect(rowsEpoch).toBeDefined();
    expect(rowsEpoch?.changes.map((change) => change.key)).toEqual([
      "CUSTOM_BLOB",
      "CUSTOM_NOTE",
      "CUSTOM_PASS",
      "CUSTOM_WEBHOOK",
      "CUSTOM_WS",
      "SCAN_INTERVAL_MS",
    ]);
    expect(Object.keys(rowsEpoch?.snapshot ?? {})).toEqual([
      "CUSTOM_BLOB",
      "CUSTOM_NOTE",
      "CUSTOM_PASS",
      "CUSTOM_WEBHOOK",
      "CUSTOM_WS",
      "SCAN_INTERVAL_MS",
    ]);
    for (const key of [
      "CUSTOM_BLOB",
      "CUSTOM_NOTE",
      "CUSTOM_PASS",
      "CUSTOM_WEBHOOK",
      "CUSTOM_WS",
    ]) {
      expect(rowsEpoch?.snapshot[key]).toBeDefined();
      expect(rowsEpoch?.snapshot[key]).not.toBe(rawEvent.snapshot[key]);
    }
    expect(rowsEpoch?.label).not.toContain("rpc.example");
    const rowsSerialized = JSON.stringify(rowsReport);
    for (const fragment of forbiddenFragments) {
      expect(rowsSerialized).not.toContain(fragment);
    }
    for (const key of [...Object.keys(secretValues), ...Object.keys(envOnly)]) {
      expect(rowsSerialized).not.toContain(key);
    }

    const dbPath = seedDb({
      rawConfigHistory: [
        {
          key: "config_history:legacy-sqlite",
          raw: JSON.stringify({ ...rawEvent, id: "legacy-sqlite" }),
        },
        { key: "config_history:broken", raw: "not json" },
      ],
    });
    const sqliteReport = buildEpochAttributionReport({
      kind: "sqlite",
      dbPath,
      generatedAtMs: NOW,
    });
    expect(sqliteReport.configEpochs).toHaveLength(1);
    expect(sqliteReport.configEpochs[0]?.epochId).toBe("legacy-sqlite");
    const sqliteSerialized = JSON.stringify(sqliteReport);
    for (const fragment of forbiddenFragments) {
      expect(sqliteSerialized).not.toContain(fragment);
    }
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
    {
      tag: "ta-exhaustion",
      count: 2,
      pricedCount: 2,
      wins: 2,
      netPnlUsd: 7,
      feesUsd: 9,
    },
    {
      tag: "tp-target",
      count: 1,
      pricedCount: 1,
      wins: 1,
      netPnlUsd: 1,
      feesUsd: 1,
    },
    {
      tag: "volatility",
      count: 1,
      pricedCount: 0,
      wins: 0,
      netPnlUsd: null,
      feesUsd: null,
    },
  ];
  expect(metrics?.exitTagBreakdown).toEqual(expectedTags);
  expect(metrics?.repeatLoserPools).toEqual([]);
}

describe("epoch attribution report", () => {
  // oxlint-disable-next-line complexity -- end-to-end attribution assertion bundle.
  it("attributes priced closes, fee retention, exit tags and repeat losers from a read-only SQLite DB", () => {
    const e1 = deployMarker("e1", T0);
    const e2 = deployMarker("e2", EPOCH2_START);
    const cfg1 = configHistoryEvent({
      id: "cfg-1",
      appliedAt: T0,
      configHash: "a".repeat(64),
      source: "baseline",
      changes: [
        { key: "MIN_POOL_TVL_USD", from: null, to: "1000" },
        { key: "TA_EXHAUSTION_ENABLED", from: null, to: "true" },
      ],
      snapshot: { MIN_POOL_TVL_USD: "1000", TA_EXHAUSTION_ENABLED: "true" },
    });
    const cfg2 = configHistoryEvent({
      id: "cfg-2",
      appliedAt: EPOCH2_START,
      configHash: "b".repeat(64),
      source: "manual-edit",
      changes: [
        { key: "MIN_POOL_TVL_USD", from: "1000", to: "2500" },
        { key: "TA_EXHAUSTION_ENABLED", from: "true", to: "false" },
      ],
      snapshot: { MIN_POOL_TVL_USD: "2500", TA_EXHAUSTION_ENABLED: "false" },
    });
    const dbPath = seedDb({
      deployEpochs: [e1, e2],
      configHistory: [cfg1, cfg2],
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

    const sqliteInput: EpochAttributionSqliteInput = { kind: "sqlite", dbPath, generatedAtMs: NOW };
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
        {
          tag: "position-loss-cap",
          count: 5,
          pricedCount: 4,
          wins: 0,
          netPnlUsd: -7.5,
          feesUsd: 1.7,
        },
      ]);
      const expectedLosers: ReadonlyArray<RepeatLoserPoolEntry> = [
        {
          poolAddress: "PoolE111",
          losingCloses: 2,
          totalCloses: 2,
          netPnlUsd: -4,
          grossFeesUsd: 0.8,
        },
        {
          poolAddress: "PoolD111",
          losingCloses: 2,
          totalCloses: 2,
          netPnlUsd: -3.5,
          grossFeesUsd: 0.9,
        },
      ];
      expect(second?.repeatLoserPools).toEqual(expectedLosers);
    }

    expect(deployEpochs[0]?.epochId).toBe("e1");
    expect(deployEpochs[1]?.gitSha).toBe("abc1234e2");
    expect(configEpochs[0]?.epochId).toBe("cfg-1");
    expect(configEpochs[1]?.source).toBe("manual-edit");
    expect(configEpochs[1]?.changes).toEqual([
      { key: "MIN_POOL_TVL_USD", from: "1000", to: "2500" },
      { key: "TA_EXHAUSTION_ENABLED", from: "true", to: "false" },
    ]);

    const text = renderEpochAttributionReport(report);
    expect(text).toContain("Epoch attribution report (generated 2026-12-02T00:00:00.000Z)");
    expect(text).toContain("deploy epochs: 2 | config epochs: 2");
    expect(text).toContain("Deploy epochs:");
    expect(text).toContain("Config epochs:");
    expect(text).toContain("1. e1 [v0.31.2, abc1234e1]");
    expect(text).toContain("fee retention 80.0%");
    expect(text).toContain("ta-exhaustion: 2 closes (priced 2, 2W, net $7.00, fees $9.00)");
    expect(text).toContain("position-loss-cap: 5 closes (priced 4, 0W, net -$7.50, fees $1.70)");
    expect(text).toContain('MIN_POOL_TVL_USD: "1000" -> "2500"');
    expect(text.indexOf("PoolE111")).toBeLessThan(text.indexOf("PoolD111"));
    expect(text).not.toContain("undefined");
  });

  it("attributes closes in half-open windows and reports pre-marker deploy/config buckets", () => {
    const dbPath = seedDb({
      deployEpochs: [deployMarker("e1", T0), deployMarker("e2", EPOCH2_START)],
      configHistory: [
        configHistoryEvent({
          id: "cfg-1",
          appliedAt: T0 + 2 * HOUR,
          configHash: "a".repeat(64),
          changes: [{ key: "SCAN_INTERVAL_MS", from: null, to: "60000" }],
        }),
        configHistoryEvent({
          id: "cfg-2",
          appliedAt: EPOCH2_START,
          configHash: "b".repeat(64),
          changes: [{ key: "SCAN_INTERVAL_MS", from: "60000", to: "30000" }],
        }),
      ],
      positions: [
        { id: "pre-deploy", pool: "PoolA111", closedAt: T0 - HOUR, realized: 1, fees: 0.1 },
        { id: "between-markers", pool: "PoolA111", closedAt: T0 + HOUR, realized: 2, fees: 0.2 },
        {
          id: "before-boundary",
          pool: "PoolB111",
          closedAt: EPOCH2_START - 1,
          realized: 3,
          fees: 0.3,
        },
        {
          id: "at-boundary",
          pool: "PoolB111",
          closedAt: EPOCH2_START,
          realized: 4,
          fees: 0.4,
        },
        {
          id: "paper-close",
          pool: "PoolC111",
          closedAt: null,
          paperExitedAt: EPOCH2_START + HOUR,
          realized: 5,
          fees: 0.5,
        },
      ],
    });

    const report = buildEpochAttributionReport({
      kind: "sqlite",
      dbPath,
      generatedAtMs: NOW,
    });

    expect(report.preMarkerDeploy.closedCount).toBe(1);
    expect(report.preMarkerDeploy.netPnlUsd).toBe(1);
    expect(report.preMarkerConfig.closedCount).toBe(2);
    expect(report.preMarkerConfig.netPnlUsd).toBe(3);
    expect(report.deployEpochs.map((epoch) => epoch.closedCount)).toEqual([2, 2]);
    expect(report.deployEpochs.map((epoch) => epoch.netPnlUsd)).toEqual([5, 9]);
    expect(report.configEpochs.map((epoch) => epoch.closedCount)).toEqual([1, 2]);
    expect(report.configEpochs.map((epoch) => epoch.netPnlUsd)).toEqual([3, 9]);

    const text = renderEpochAttributionReport(report);
    expect(text).toContain("Pre-marker deploy closes:");
    expect(text).toContain("Pre-marker config closes:");
  });

  it("keeps pre-marker buckets empty when no deploy or config marker exists", () => {
    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [],
      configHistoryEvents: [],
      positions: [
        {
          positionId: "p1",
          poolAddress: "PoolA111",
          closedAtMs: T0 + HOUR,
          realizedPnlUsd: 1,
          cumulativeFeesClaimedUsd: 0.1,
        },
      ],
      auditRows: [],
      generatedAtMs: NOW,
    });
    expect(report.deployEpochs).toEqual([]);
    expect(report.configEpochs).toEqual([]);
    expect(report.preMarkerDeploy.closedCount).toBe(0);
    expect(report.preMarkerConfig.closedCount).toBe(0);
  });

  // oxlint-disable-next-line complexity -- assertion bundle covering every null metric and renderer fallback.
  it("keeps unpriced closes and all-unpriced exit tags null rather than fabricating $0.00", () => {
    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [deployMarker("only-unpriced", T0)],
      configHistoryEvents: [
        configHistoryEvent({
          id: "cfg",
          appliedAt: T0,
          configHash: "a".repeat(64),
          changes: [{ key: "SCAN_INTERVAL_MS", from: null, to: "60000" }],
        }),
      ],
      positions: [
        {
          positionId: "u1",
          poolAddress: "PoolU111",
          closedAtMs: T0 + HOUR,
          realizedPnlUsd: null,
          cumulativeFeesClaimedUsd: 0.5,
        },
        {
          positionId: "u2",
          poolAddress: "PoolU111",
          closedAtMs: T0 + 2 * HOUR,
          realizedPnlUsd: Number.NaN,
          cumulativeFeesClaimedUsd: 0.25,
        },
        {
          positionId: "u3",
          poolAddress: "PoolU111",
          closedAtMs: T0 + 3 * HOUR,
          realizedPnlUsd: Number.POSITIVE_INFINITY,
          cumulativeFeesClaimedUsd: 0.25,
        },
      ],
      auditRows: [
        {
          positionId: "u1",
          action: "EXIT",
          reasoning: "[volatility] High volatility",
          timestamp: T0 + HOUR,
          executed: true,
        },
        {
          positionId: "u2",
          action: "EXIT",
          reasoning: "[volatility] High volatility",
          timestamp: T0 + 2 * HOUR,
          executed: true,
        },
        {
          positionId: "u3",
          action: "EXIT",
          reasoning: "[volatility] High volatility",
          timestamp: T0 + 3 * HOUR,
          executed: true,
        },
      ],
      generatedAtMs: NOW,
    });

    for (const epoch of [...report.deployEpochs, ...report.configEpochs]) {
      expect(epoch.closedCount).toBe(3);
      expect(epoch.pricedCount).toBe(0);
      expect(epoch.unpricedCount).toBe(3);
      expect(epoch.wins).toBe(0);
      expect(epoch.winRatePct).toBeNull();
      expect(epoch.netPnlUsd).toBeNull();
      expect(epoch.grossFeesUsd).toBeNull();
      expect(epoch.priceIlDragUsd).toBeNull();
      expect(epoch.feeRetentionPct).toBeNull();
      expect(epoch.exitTagBreakdown).toEqual([
        {
          tag: "volatility",
          count: 3,
          pricedCount: 0,
          wins: 0,
          netPnlUsd: null,
          feesUsd: null,
        },
      ]);
      expect(epoch.repeatLoserPools).toEqual([]);
    }

    const text = renderEpochAttributionReport(report);
    expect(text).toContain("net PnL n/a");
    expect(text).toContain("gross fees n/a");
    expect(text).toContain("price/IL drag n/a");
    expect(text).toContain("fee retention n/a");
    expect(text).toContain("win rate n/a");
    expect(text).toContain("volatility: 3 closes (priced 0, 0W, net n/a, fees n/a)");
    expect(text).not.toContain("$0.00");
    expect(text).not.toContain("NaN");
    expect(text).not.toContain("Infinity");
    expect(text).not.toContain("undefined");
  });

  it("reports zero gross fees for a priced zero-fee close but keeps fee retention null", () => {
    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [deployMarker("zero-fee", T0)],
      configHistoryEvents: [],
      positions: [
        {
          positionId: "z1",
          poolAddress: "PoolZ111",
          closedAtMs: T0 + HOUR,
          realizedPnlUsd: 5,
          cumulativeFeesClaimedUsd: 0,
        },
      ],
      auditRows: [
        {
          positionId: "z1",
          action: "EXIT",
          reasoning: "[tp-target] done",
          timestamp: T0 + HOUR,
          executed: true,
        },
      ],
      generatedAtMs: NOW,
    });
    const epoch = report.deployEpochs[0];
    expect(epoch?.pricedCount).toBe(1);
    expect(epoch?.netPnlUsd).toBe(5);
    expect(epoch?.grossFeesUsd).toBe(0);
    expect(epoch?.priceIlDragUsd).toBe(5);
    expect(epoch?.feeRetentionPct).toBeNull();
    expect(epoch?.exitTagBreakdown).toEqual([
      {
        tag: "tp-target",
        count: 1,
        pricedCount: 1,
        wins: 1,
        netPnlUsd: 5,
        feesUsd: 0,
      },
    ]);
    const text = renderEpochAttributionReport(report);
    expect(text).toContain("fee retention n/a");
    expect(text).not.toContain("fee retention 0.0%");
  });

  it("ranks repeat-loser pools by worst net PnL with pool-address tie-break and keeps exit tags priced-only", () => {
    const positions: EpochAttributionPositionRow[] = [
      {
        positionId: "a1",
        poolAddress: "PoolA111",
        closedAtMs: T0 + HOUR,
        realizedPnlUsd: -2,
        cumulativeFeesClaimedUsd: 0.5,
      },
      {
        positionId: "a2",
        poolAddress: "PoolA111",
        closedAtMs: T0 + 2 * HOUR,
        realizedPnlUsd: -1,
        cumulativeFeesClaimedUsd: 0.5,
      },
      {
        positionId: "b1",
        poolAddress: "PoolB111",
        closedAtMs: T0 + 3 * HOUR,
        realizedPnlUsd: -5,
        cumulativeFeesClaimedUsd: 1,
      },
      {
        positionId: "b2",
        poolAddress: "PoolB111",
        closedAtMs: T0 + 4 * HOUR,
        realizedPnlUsd: -4,
        cumulativeFeesClaimedUsd: 1,
      },
      {
        positionId: "c1",
        poolAddress: "PoolC111",
        closedAtMs: T0 + 5 * HOUR,
        realizedPnlUsd: 6,
        cumulativeFeesClaimedUsd: 1,
      },
      {
        positionId: "c2",
        poolAddress: "PoolC111",
        closedAtMs: T0 + 6 * HOUR,
        realizedPnlUsd: -2,
        cumulativeFeesClaimedUsd: 1,
      },
      {
        positionId: "d1",
        poolAddress: "PoolD111",
        closedAtMs: T0 + 7 * HOUR,
        realizedPnlUsd: -1,
        cumulativeFeesClaimedUsd: 0.25,
      },
      {
        positionId: "d2",
        poolAddress: "PoolD111",
        closedAtMs: T0 + 8 * HOUR,
        realizedPnlUsd: -1,
        cumulativeFeesClaimedUsd: 0.25,
      },
      {
        positionId: "d3",
        poolAddress: "PoolD111",
        closedAtMs: T0 + 9 * HOUR,
        realizedPnlUsd: null,
        cumulativeFeesClaimedUsd: 0.5,
      },
      {
        positionId: "e1",
        poolAddress: "PoolE111",
        closedAtMs: T0 + 10 * HOUR,
        realizedPnlUsd: -1,
        cumulativeFeesClaimedUsd: 0.5,
      },
      {
        positionId: "e2",
        poolAddress: "PoolE111",
        closedAtMs: T0 + 11 * HOUR,
        realizedPnlUsd: -1,
        cumulativeFeesClaimedUsd: 0.5,
      },
    ];
    const auditRows: EpochAttributionAuditRow[] = [
      ...["a1", "a2", "c2"].map((positionId) => ({
        positionId,
        action: "EXIT",
        reasoning: "[ta-exhaustion] RSI(2) extreme",
        timestamp: T0 + HOUR,
        executed: true,
      })),
      ...["b1", "b2", "d1", "d2", "d3", "e1", "e2"].map((positionId) => ({
        positionId,
        action: "EXIT",
        reasoning: "[position-loss-cap] mark PnL below cap",
        timestamp: T0 + 2 * HOUR,
        executed: true,
      })),
      {
        positionId: "c1",
        action: "EXIT",
        reasoning: "[tp-target] target reached",
        timestamp: T0 + 5 * HOUR,
        executed: true,
      },
    ];
    const input: EpochAttributionRowsInput = {
      kind: "rows",
      deployEpochs: [deployMarker("e1", T0)],
      configHistoryEvents: [],
      positions,
      auditRows,
      generatedAtMs: NOW,
    };
    const report = buildEpochAttributionReport(input);
    const epoch = report.deployEpochs[0];

    expect(epoch?.closedCount).toBe(11);
    expect(epoch?.pricedCount).toBe(10);
    expect(epoch?.unpricedCount).toBe(1);
    expect(epoch?.netPnlUsd).toBe(-12);
    expect(epoch?.grossFeesUsd).toBe(6.5);
    expect(epoch?.exitTagBreakdown).toEqual([
      {
        tag: "position-loss-cap",
        count: 7,
        pricedCount: 6,
        wins: 0,
        netPnlUsd: -13,
        feesUsd: 3.5,
      },
      {
        tag: "ta-exhaustion",
        count: 3,
        pricedCount: 3,
        wins: 0,
        netPnlUsd: -5,
        feesUsd: 2,
      },
      {
        tag: "tp-target",
        count: 1,
        pricedCount: 1,
        wins: 1,
        netPnlUsd: 6,
        feesUsd: 1,
      },
    ]);
    expect(epoch?.repeatLoserPools).toEqual([
      {
        poolAddress: "PoolB111",
        losingCloses: 2,
        totalCloses: 2,
        netPnlUsd: -9,
        grossFeesUsd: 2,
      },
      {
        poolAddress: "PoolA111",
        losingCloses: 2,
        totalCloses: 2,
        netPnlUsd: -3,
        grossFeesUsd: 1,
      },
      {
        poolAddress: "PoolD111",
        losingCloses: 2,
        totalCloses: 3,
        netPnlUsd: -2,
        grossFeesUsd: 0.5,
      },
      {
        poolAddress: "PoolE111",
        losingCloses: 2,
        totalCloses: 2,
        netPnlUsd: -2,
        grossFeesUsd: 1,
      },
    ]);

    const text = renderEpochAttributionReport(report);
    expect(text.indexOf("PoolB111")).toBeLessThan(text.indexOf("PoolA111"));
    expect(text.indexOf("PoolD111")).toBeLessThan(text.indexOf("PoolE111"));
    expect(text).toContain("ta-exhaustion: 3 closes (priced 3, 0W, net -$5.00, fees $2.00)");
    expect(text).toContain("position-loss-cap: 7 closes (priced 6, 0W, net -$13.00, fees $3.50)");
    expect(text).toContain("PoolB111: 2/2 losing closes, net -$9.00, gross fees $2.00");
  });

  it("prefers executed EXIT audit rows, falls back to unknown, and scrubs credential-shaped tags", () => {
    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [deployMarker("e1", T0)],
      configHistoryEvents: [],
      positions: [
        {
          positionId: "p1",
          poolAddress: "PoolA111",
          closedAtMs: T0 + HOUR,
          realizedPnlUsd: 1,
          cumulativeFeesClaimedUsd: 0.1,
        },
        {
          positionId: "p2",
          poolAddress: "PoolA111",
          closedAtMs: T0 + 2 * HOUR,
          realizedPnlUsd: 1,
          cumulativeFeesClaimedUsd: 0.1,
        },
        {
          positionId: "p3",
          poolAddress: "PoolA111",
          closedAtMs: T0 + 3 * HOUR,
          realizedPnlUsd: 1,
          cumulativeFeesClaimedUsd: 0.1,
        },
        {
          positionId: "p4",
          poolAddress: "PoolA111",
          closedAtMs: T0 + 4 * HOUR,
          realizedPnlUsd: 1,
          cumulativeFeesClaimedUsd: 0.1,
        },
      ],
      auditRows: [
        {
          positionId: "p1",
          action: "EXIT",
          reasoning: "[tp-target] rejected",
          timestamp: T0 + HOUR,
          executed: false,
        },
        {
          positionId: "p1",
          action: "EXIT",
          reasoning: "[ta-exhaustion] executed",
          timestamp: T0 + HOUR - 1,
          executed: true,
        },
        {
          positionId: "p2",
          action: "EXIT",
          reasoning: `[${SYNTHETIC_SK}] executed`,
          timestamp: T0 + 2 * HOUR,
          executed: true,
        },
        {
          positionId: "p3",
          action: "EXIT",
          reasoning: `[${SYNTHETIC_WS}] executed`,
          timestamp: T0 + 3 * HOUR,
          executed: true,
        },
        {
          positionId: "p4",
          action: "ENTER",
          reasoning: "[ta-exhaustion] not an exit",
          timestamp: T0 + 4 * HOUR,
          executed: true,
        },
      ],
      generatedAtMs: NOW,
    });
    const breakdown = report.deployEpochs[0]?.exitTagBreakdown ?? [];
    const tags = breakdown.map((entry) => entry.tag);
    expect(tags).toContain("ta-exhaustion");
    expect(tags).toContain("unknown");
    expect(breakdown.find((entry) => entry.tag === "unknown")?.count).toBe(1);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(SYNTHETIC_SK);
    expect(serialized).not.toContain("rpc.example");
    expect(renderEpochAttributionReport(report)).not.toContain(SYNTHETIC_SK);
  });

  // oxlint-disable-next-line complexity -- assertion bundle covering generatedAtMs validation and marker filtering.
  it("rejects invalid generatedAtMs, defaults omitted generatedAtMs, and filters invalid marker timestamps", () => {
    const baseInput = {
      kind: "rows" as const,
      deployEpochs: [
        deployMarker("valid", T0),
        deployMarker("nan", Number.NaN),
        deployMarker("inf", Number.POSITIVE_INFINITY),
        deployMarker("out-of-range", 8.64e15 + 1),
      ],
      configHistoryEvents: [
        configHistoryEvent({ id: "cfg-valid", appliedAt: T0, configHash: "a".repeat(64) }),
        configHistoryEvent({ id: "cfg-nan", appliedAt: Number.NaN, configHash: "b".repeat(64) }),
        configHistoryEvent({
          id: "cfg-out",
          appliedAt: -8.64e15 - 1,
          configHash: "c".repeat(64),
        }),
      ],
      positions: [],
      auditRows: [],
    };

    const before = Date.now();
    const report = buildEpochAttributionReport(baseInput);
    const after = Date.now();
    expect(report.generatedAtMs).toBeGreaterThanOrEqual(before);
    expect(report.generatedAtMs).toBeLessThanOrEqual(after);
    expect(report.deployEpochs.map((epoch) => epoch.epochId)).toEqual(["valid"]);
    expect(report.configEpochs.map((epoch) => epoch.epochId)).toEqual(["cfg-valid"]);

    const validReport = buildEpochAttributionReport({ ...baseInput, generatedAtMs: T0 });
    expect(validReport.generatedAtMs).toBe(T0);

    for (const generatedAtMs of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1e20,
      8.64e15 + 1,
      -8.64e15 - 1,
    ]) {
      expect(() => buildEpochAttributionReport({ ...baseInput, generatedAtMs })).toThrow(
        RangeError,
      );
    }

    const configReport = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [],
      configHistoryEvents: [
        configHistoryEvent({ id: "cfg-render", appliedAt: T0, configHash: "a".repeat(64) }),
      ],
      positions: [],
      auditRows: [],
      generatedAtMs: NOW,
    });
    const configEpoch = configReport.configEpochs[0];
    if (configEpoch === undefined) throw new Error("expected config epoch");
    const rendered = renderEpochAttributionReport({
      ...configReport,
      generatedAtMs: Number.NaN,
      configEpochs: [{ ...configEpoch, startedAtMs: Number.POSITIVE_INFINITY }],
    });
    expect(rendered).toContain("generated invalid");
    expect(rendered).toContain("invalid -> open");
    expect(rendered).not.toContain("Invalid Date");
    expect(rendered).not.toContain("NaN");
  });

  it("throws RangeError for non-finite or out-of-range row closedAtMs instead of dropping the row", () => {
    for (const closedAtMs of [Number.NaN, Number.POSITIVE_INFINITY, 8.64e15 + 1, -8.64e15 - 1]) {
      expect(() =>
        buildEpochAttributionReport({
          kind: "rows",
          deployEpochs: [deployMarker("e1", T0)],
          configHistoryEvents: [],
          positions: [
            {
              positionId: "p1",
              poolAddress: "PoolA111",
              closedAtMs,
              realizedPnlUsd: 1,
              cumulativeFeesClaimedUsd: 0.1,
            },
          ],
          auditRows: [],
          generatedAtMs: NOW,
        }),
      ).toThrow(RangeError);
    }
  });

  it("ignores null or blank pool addresses for repeat-losers and null position ids for audit tags", () => {
    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [deployMarker("e1", T0)],
      configHistoryEvents: [],
      positions: [
        {
          positionId: null,
          poolAddress: null,
          closedAtMs: T0 + HOUR,
          realizedPnlUsd: -2,
          cumulativeFeesClaimedUsd: 0.5,
        },
        {
          positionId: "",
          poolAddress: "",
          closedAtMs: T0 + 2 * HOUR,
          realizedPnlUsd: -1,
          cumulativeFeesClaimedUsd: 0.5,
        },
        {
          positionId: "  ",
          poolAddress: "   ",
          closedAtMs: T0 + 3 * HOUR,
          realizedPnlUsd: -1.5,
          cumulativeFeesClaimedUsd: 0.25,
        },
        {
          positionId: "p-valid-1",
          poolAddress: "PoolA111",
          closedAtMs: T0 + 4 * HOUR,
          realizedPnlUsd: -1,
          cumulativeFeesClaimedUsd: 0.25,
        },
        {
          positionId: "p-valid-2",
          poolAddress: "PoolA111",
          closedAtMs: T0 + 5 * HOUR,
          realizedPnlUsd: -1,
          cumulativeFeesClaimedUsd: 0.25,
        },
      ],
      auditRows: [
        {
          positionId: null,
          action: "EXIT",
          reasoning: "[tp-target] null id",
          timestamp: T0 + HOUR,
          executed: true,
        },
        {
          positionId: "",
          action: "EXIT",
          reasoning: "[tp-target] empty id",
          timestamp: T0 + 2 * HOUR,
          executed: true,
        },
        {
          positionId: "p-valid-1",
          action: "EXIT",
          reasoning: "[ta-exhaustion] RSI(2) extreme",
          timestamp: T0 + 4 * HOUR,
          executed: true,
        },
      ],
      generatedAtMs: NOW,
    });
    const epoch = report.deployEpochs[0];
    expect(epoch?.closedCount).toBe(5);
    expect(epoch?.pricedCount).toBe(5);
    expect(epoch?.repeatLoserPools).toEqual([
      {
        poolAddress: "PoolA111",
        losingCloses: 2,
        totalCloses: 2,
        netPnlUsd: -2,
        grossFeesUsd: 0.5,
      },
    ]);
    expect(epoch?.repeatLoserPools.some((pool) => pool.poolAddress.trim().length === 0)).toBe(
      false,
    );
    const tags = epoch?.exitTagBreakdown ?? [];
    expect(tags.find((entry) => entry.tag === "unknown")?.count).toBe(4);
    expect(tags.find((entry) => entry.tag === "ta-exhaustion")?.count).toBe(1);
    expect(renderEpochAttributionReport(report)).toContain(
      "PoolA111: 2/2 losing closes, net -$2.00, gross fees $0.50",
    );
  });

  it("throws EpochAttributionReadError with stable codes for missing, directory, and corrupt databases", () => {
    const missing = captureReadError(tempDbPath());
    expect(missing.code).toBe("not_found");
    expect(missing.name).toBe("EpochAttributionReadError");
    expect(missing.message).toContain("not found");

    const directory = captureReadError(tempDirPath());
    expect(directory.code).toBe("unreadable");
    expect(directory.message).toContain("not a regular file");

    const corruptPath = tempDbPath();
    writeFileSync(corruptPath, "not a sqlite database");
    const corrupt = captureReadError(corruptPath);
    expect(corrupt.code).toBe("unreadable");
    expect(corrupt.message).toContain("unreadable");
    expect(corrupt.message).not.toContain("file is not a database");
  });

  it("chunks audit lookups across more than 500 closed positions", () => {
    const positions: SeedPosition[] = Array.from({ length: 502 }, (_, index) => ({
      id: `p-${String(index).padStart(3, "0")}`,
      pool: "PoolChunk111",
      closedAt: T0 + HOUR + index * 1000,
      realized: 1,
      fees: 0.25,
    }));
    const dbPath = seedDb({
      deployEpochs: [deployMarker("e1", T0)],
      positions,
      auditRows: [
        {
          positionId: "p-000",
          reasoning: "[tp-target] first chunk",
          timestamp: T0 + HOUR,
          executed: 1,
        },
        {
          positionId: "p-501",
          reasoning: "[tp-target] last chunk",
          timestamp: T0 + HOUR + 501_000,
          executed: 1,
        },
      ],
    });
    const report = buildEpochAttributionReport({ kind: "sqlite", dbPath, generatedAtMs: NOW });
    const epoch = report.deployEpochs[0];
    expect(epoch?.closedCount).toBe(502);
    expect(epoch?.pricedCount).toBe(502);
    expect(epoch?.exitTagBreakdown).toContainEqual({
      tag: "tp-target",
      count: 2,
      pricedCount: 2,
      wins: 2,
      netPnlUsd: 2,
      feesUsd: 0.5,
    });
    expect(epoch?.exitTagBreakdown).toContainEqual({
      tag: "unknown",
      count: 500,
      pricedCount: 500,
      wins: 500,
      netPnlUsd: 500,
      feesUsd: 125,
    });
  });

  it("uses index-backed query plans for metadata, closed positions, and audit attribution reads", () => {
    const dbPath = seedDb({
      deployEpochs: [deployMarker("e1", T0)],
      configHistory: [
        configHistoryEvent({ id: "cfg-1", appliedAt: T0, configHash: "a".repeat(64) }),
      ],
      positions: [{ id: "p1", pool: "PoolA111", closedAt: T0 + HOUR, realized: 1, fees: 0.1 }],
      auditRows: [
        {
          positionId: "p1",
          reasoning: "[tp-target] done",
          timestamp: T0 + HOUR,
          executed: 1,
        },
      ],
    });

    const metadataPlan = explainQueryPlan(
      dbPath,
      "EXPLAIN QUERY PLAN SELECT key, value FROM metadata WHERE key >= ? AND key < ?",
      ["deploy_epoch:", "deploy_epoch;"],
    );
    expect(metadataPlan).toContain("USING INDEX");
    expect(metadataPlan).not.toContain("SCAN metadata");

    const positionsPlan = explainQueryPlan(
      dbPath,
      `EXPLAIN QUERY PLAN SELECT position_id, pool_address,
          COALESCE(closed_at, paper_exited_at) AS closed_at,
          realized_pnl_usd AS realized_pnl_usd,
          cumulative_fees_claimed_usd AS cumulative_fees_claimed_usd
        FROM positions
        WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
        ORDER BY COALESCE(closed_at, paper_exited_at) ASC, timestamp ASC, rowid ASC`,
    );
    expect(positionsPlan).toContain("idx_positions_closed_expr");
    expect(positionsPlan).not.toContain("TEMP B-TREE");
    expect(positionsPlan).not.toContain("USE TEMP B-TREE");

    const auditPlan = explainQueryPlan(
      dbPath,
      `EXPLAIN QUERY PLAN SELECT position_id, action, reasoning, timestamp, executed
        FROM audit
        WHERE position_id IN (?, ?) AND action = 'EXIT'`,
      ["p1", "p2"],
    );
    expect(auditPlan).toContain("idx_audit_position_id");
    expect(auditPlan).not.toContain("SCAN audit");
  });

  // oxlint-disable-next-line complexity -- CLI journey assertion bundle (text, JSON, conflicts, missing DB).
  it("runs prism forensics --epoch-attribution (text and JSON) and rejects conflicting flags", () => {
    const dbPath = seedDb({
      deployEpochs: [deployMarker("cli-e1", T0)],
      configHistory: [
        configHistoryEvent({
          id: "cli-cfg",
          appliedAt: T0,
          configHash: "a".repeat(64),
          changes: [{ key: "SCAN_INTERVAL_MS", from: null, to: "60000" }],
          snapshot: { SCAN_INTERVAL_MS: "60000" },
        }),
      ],
      positions: [
        {
          id: "cli-p1",
          pool: "PoolCli111",
          closedAt: T0 + HOUR,
          realized: 2.5,
          fees: 0.5,
        },
      ],
      auditRows: [
        {
          positionId: "cli-p1",
          reasoning: "[ta-exhaustion] RSI(2) high",
          timestamp: T0 + HOUR,
          executed: 1,
        },
      ],
    });
    const dir = tempDirPath();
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
    const run = (args: string[]) =>
      Bun.spawnSync([process.execPath, CLI, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      });

    const textResult = run(["forensics", "--epoch-attribution", "--db", dbPath]);
    const textStdout = new TextDecoder().decode(textResult.stdout);
    const textStderr = new TextDecoder().decode(textResult.stderr);
    expect(textResult.exitCode, textStderr).toBe(0);
    expect(textStdout).toContain("Epoch attribution report (generated");
    expect(textStdout).toContain("Deploy epochs:");
    expect(textStdout).toContain("Config epochs:");
    expect(textStdout).toContain("ta-exhaustion: 1 closes (priced 1, 1W, net $2.50, fees $0.50)");
    expect(textStdout).toContain("net PnL $2.50");

    const jsonResult = run(["forensics", "--epoch-attribution", "--json", "--db", dbPath]);
    const jsonStderr = new TextDecoder().decode(jsonResult.stderr);
    expect(jsonResult.exitCode, jsonStderr).toBe(0);
    // SAFETY: stdout is the CLI's own JSON report document; fields are asserted below.
    const parsed = JSON.parse(new TextDecoder().decode(jsonResult.stdout)) as {
      generatedAtMs: number;
      preMarkerDeploy: { closedCount: number };
      preMarkerConfig: { closedCount: number };
      deployEpochs: Array<{ epochId: string; closedCount: number; netPnlUsd: number | null }>;
      configEpochs: Array<{
        epochId: string;
        changes: Array<{ key: string; from: string | null; to: string | null }>;
      }>;
    };
    expect(parsed.generatedAtMs).toBeGreaterThan(0);
    expect(parsed.deployEpochs[0]).toMatchObject({
      epochId: "cli-e1",
      closedCount: 1,
      netPnlUsd: 2.5,
    });
    expect(parsed.configEpochs[0]?.epochId).toBe("cli-cfg");
    expect(parsed.configEpochs[0]?.changes).toEqual([
      { key: "SCAN_INTERVAL_MS", from: null, to: "60000" },
    ]);
    expect(parsed.preMarkerDeploy.closedCount).toBe(0);
    expect(parsed.preMarkerConfig.closedCount).toBe(0);

    const conflicts = [
      ["forensics", "--epoch-attribution", "--reconcile", "--db", dbPath],
      ["forensics", "--epoch-attribution", "--strategy-scorecard", "--db", dbPath],
      ["forensics", "--epoch-attribution", "--paper-drift", "--db", dbPath],
      ["forensics", "--epoch-attribution", "--paper-db", dbPath, "--db", dbPath],
      ["forensics", "--epoch-attribution", "--window", "7", "--db", dbPath],
      ["forensics", "--epoch-attribution", "--all", "--db", dbPath],
      ["forensics", "--epoch-attribution", "--out", "/tmp/x", "--db", dbPath],
      ["forensics", "--epoch-attribution", "--top", "1", "--db", dbPath],
      ["forensics", "--epoch-attribution", "--wallet", "Foo", "--db", dbPath],
      ["forensics", "--epoch-attribution", "--live-db", "/tmp/y", "--db", dbPath],
    ];
    for (const args of conflicts) {
      const result = run(args);
      const stderr = new TextDecoder().decode(result.stderr);
      expect(result.exitCode).toBe(1);
      expect(stderr).toContain("forensics failed:");
      expect(stderr).toContain("cannot be combined");
    }

    const missing = run(["forensics", "--epoch-attribution", "--db", join(dir, "missing.db")]);
    const missingStderr = new TextDecoder().decode(missing.stderr);
    expect(missing.exitCode).toBe(1);
    expect(missingStderr).toContain("forensics failed:");
    expect(missingStderr).toContain("not found");
  }, 120_000);
});
