import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  buildEpochAttributionReport,
  computeConfigEpochDiff,
  EpochAttributionReadError,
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

const SYNTHETIC_SK = ["sk", "-", "a".repeat(16), "1".repeat(10)].join("");
const SYNTHETIC_TOK = ["tok", "_", "a".repeat(6), "1".repeat(10)].join("");
const SYNTHETIC_WEBHOOK = [
  "https://discord.com/api/",
  "webhooks/",
  "1".repeat(10),
  "/",
  "a".repeat(16),
].join("");
const SYNTHETIC_WS = ["wss://rpc.example/v2/", "a".repeat(24), "1".repeat(6)].join("");
const SYNTHETIC_PASS = ["password", "=", "hunter2"].join("");
const SYNTHETIC_MISC = [
  ["secret", "=", "topsecretvalue"].join(""),
  ["token", "=", SYNTHETIC_TOK].join(""),
].join(" ");
const BASE58_SECRET = "123456789ABCDEFGH".repeat(6).slice(0, 88);
const SYNTHETIC_RPC_URL = [
  "https://rpc.example/?",
  ["api", "key"].join("-"),
  "=",
  ["secret", "rpc"].join("-"),
].join("");

const SECRET_VALUES = {
  WALLET_PRIVATE_KEY: ["wallet", "secret", "value"].join("-"),
  HELIUS_API_KEY: ["helius", "secret", "value"].join("-"),
  SOLANA_RPC_URL: SYNTHETIC_RPC_URL,
  TELEGRAM_BOT_TOKEN: ["telegram", "secret", "token"].join("-"),
  CLOUDFLARE_API_TOKEN: ["cloudflare", "secret", "token"].join("-"),
} as const;

const FORBIDDEN_STRINGS = [...Object.keys(SECRET_VALUES), ...Object.values(SECRET_VALUES)];

const ENV_ONLY_VALUES = {
  CLOUDFLARE_ACCOUNT_ID: ["cf", "account", "secret"].join("-"),
  OPENCODE_ORG_ID: ["opencode", "org", "secret"].join("-"),
  PRISM_CONFIG_DIR: "/home/user/.config/prism",
  PRISM_CREDENTIALS_FILE: "/home/user/.config/prism/credentials.json",
  PRISM_DATA_DIR: "/home/user/.prism-data",
  PRISM_VEC0_PATH: "/opt/vec0.so",
  TELEGRAM_CHAT_ID: "123456789",
  COPY_SIGNALS_V2_FEED_ID: ["feed", "secret", "id"].join("-"),
} as const;

const INNOCUOUS_SECRET_VALUES = {
  CUSTOM_NOTE: SYNTHETIC_SK,
  CUSTOM_DISCORD_FEED: SYNTHETIC_WEBHOOK,
  CUSTOM_WS_FEED: SYNTHETIC_WS,
  CUSTOM_PASS_NOTE: SYNTHETIC_PASS,
  CUSTOM_MISC: SYNTHETIC_MISC,
  CUSTOM_BLOB: BASE58_SECRET,
} as const;

const INNOCUOUS_SECRET_FRAGMENTS = [
  SYNTHETIC_SK,
  "discord.com",
  "rpc.example",
  "hunter2",
  "topsecretvalue",
  SYNTHETIC_TOK,
  BASE58_SECRET,
] as const;

const LEGACY_SK = ["sk", "-", "old".repeat(6)].join("");
const LEGACY_PASSWORD = ["password", "=", "oldpassword"].join("");
const LEGACY_SECRET = ["secret", "=", "oldsecret"].join("");
const LEGACY_HELIUS_KEY = ["old", "helius", "key"].join("-");
const NEW_HELIUS_KEY = ["new", "helius", "key"].join("-");
const LEGACY_HELIUS_SECRET = ["helius", "secret"].join("-");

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

function tempDirPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-config-epoch-dir-"));
  dirs.push(dir);
  return dir;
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

  it("strips env-only keys from direct snapshot calls", () => {
    const diff = computeConfigEpochDiff({}, { ...ENV_ONLY_VALUES, SCAN_INTERVAL_MS: "60000" });
    expect(Object.keys(diff.snapshot)).toEqual(["SCAN_INTERVAL_MS"]);
    expect(diff.changedKeys).toEqual(["SCAN_INTERVAL_MS"]);
    expect(diff.diff).toEqual([{ key: "SCAN_INTERVAL_MS", before: null, after: "60000" }]);
    const serialized = JSON.stringify(diff);
    for (const [key, value] of Object.entries(ENV_ONLY_VALUES)) {
      expect(serialized).not.toContain(key);
      expect(serialized).not.toContain(value);
    }
  });

  it("tracks known non-secret TOKEN/WALLET/RPC knobs and strips unknown credential-shaped keys", () => {
    const previous = {
      MAX_POSITIONS_PER_TOKEN: "1",
      JUPITER_TOKEN_RISK_ENABLED: "false",
      GOPLUS_TOKEN_RISK_ENABLED: "false",
      ENTRY_SIZE_WALLET_FRACTION: "0.5",
      MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD: "0",
      RPC_MIN_INTERVAL_MS: "0",
    };
    const current = {
      ...previous,
      MAX_POSITIONS_PER_TOKEN: "2",
      JUPITER_TOKEN_RISK_ENABLED: "true",
      GOPLUS_TOKEN_RISK_ENABLED: "true",
      ENTRY_SIZE_WALLET_FRACTION: "0.25",
      MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD: "500000",
      RPC_MIN_INTERVAL_MS: "250",
    };
    const diff = computeConfigEpochDiff(previous, current);
    expect(Object.keys(diff.snapshot)).toEqual(Object.keys(previous).sort());
    expect(diff.changedKeys).toEqual(Object.keys(previous).sort());
    expect(diff.configHash).not.toBe(computeConfigEpochDiff(previous, previous).configHash);
    const currentByKey = new Map(Object.entries(current));
    for (const [key, before] of Object.entries(previous)) {
      expect(diff.diff).toContainEqual({
        key,
        before,
        after: currentByKey.get(key) ?? null,
      });
    }

    const unknown = computeConfigEpochDiff(
      {},
      {
        DISCORD_WEBHOOK: SYNTHETIC_WEBHOOK,
        CUSTOM_AUTH: ["auth", "value"].join("-"),
        CUSTOM_CREDENTIAL: ["credential", "value"].join("-"),
        CUSTOM_KEY: ["key", "value"].join("-"),
        CUSTOM_TOKEN: ["token", "value"].join("-"),
        CUSTOM_SECRET: ["secret", "value"].join("-"),
        CUSTOM_URL: ["https://example.com/?", "x", "=", "1"].join(""),
        CUSTOM_ENDPOINT: ["https://example.com"].join(""),
        CUSTOM_PASSWORD: ["password", "value"].join("-"),
        CUSTOM_PRIVATE: ["private", "value"].join("-"),
        CUSTOM_WALLET: ["wallet", "value"].join("-"),
        CUSTOM_RPC: ["rpc", "value"].join("-"),
        SCAN_INTERVAL_MS: "60000",
      },
    );
    expect(Object.keys(unknown.snapshot)).toEqual(["SCAN_INTERVAL_MS"]);
    expect(unknown.changedKeys).toEqual(["SCAN_INTERVAL_MS"]);
  });

  // oxlint-disable-next-line complexity -- assertion bundle covering write-time and read-time secret scrubbing.
  it("scrubs secret-shaped values under innocuous keys on write and re-redacts persisted diffs on read", async () => {
    const diff = computeConfigEpochDiff({}, INNOCUOUS_SECRET_VALUES);
    const serializedDiff = JSON.stringify(diff);
    for (const fragment of INNOCUOUS_SECRET_FRAGMENTS) {
      expect(serializedDiff).not.toContain(fragment);
    }
    for (const [key, rawValue] of Object.entries(INNOCUOUS_SECRET_VALUES)) {
      expect(diff.snapshot[key]).toBeDefined();
      expect(diff.snapshot[key]).not.toBe(rawValue);
    }

    const written = await runWithMemoryDb((db) =>
      Effect.gen(function* () {
        const record = yield* recordConfigEpoch({
          db,
          snapshot: { ...INNOCUOUS_SECRET_VALUES, SCAN_INTERVAL_MS: "60000" },
          prismVersion: "0.31.2",
          now: T0,
        });
        const rows = yield* db.getMetadataByPrefix("config_epoch:");
        return { record, rows };
      }),
    );
    expect(written.record).not.toBeNull();
    for (const raw of written.rows.values()) {
      for (const fragment of INNOCUOUS_SECRET_FRAGMENTS) {
        expect(raw).not.toContain(fragment);
      }
    }

    const legacyRecord = {
      epochId: "legacy-1",
      configHash: "a".repeat(64),
      parentEpochId: null,
      startedAtMs: T0,
      changedKeys: [
        "CUSTOM_NOTE",
        "CUSTOM_WS_FEED",
        "CUSTOM_PASS_NOTE",
        "CUSTOM_MISC",
        "CUSTOM_BLOB",
        "CUSTOM_DISCORD_FEED",
        "HELIUS_API_KEY",
      ],
      diff: [
        {
          key: "CUSTOM_NOTE",
          before: LEGACY_SK,
          after: INNOCUOUS_SECRET_VALUES.CUSTOM_NOTE,
        },
        {
          key: "CUSTOM_WS_FEED",
          before: null,
          after: INNOCUOUS_SECRET_VALUES.CUSTOM_WS_FEED,
        },
        {
          key: "CUSTOM_PASS_NOTE",
          before: LEGACY_PASSWORD,
          after: INNOCUOUS_SECRET_VALUES.CUSTOM_PASS_NOTE,
        },
        {
          key: "CUSTOM_MISC",
          before: LEGACY_SECRET,
          after: INNOCUOUS_SECRET_VALUES.CUSTOM_MISC,
        },
        {
          key: "CUSTOM_BLOB",
          before: null,
          after: INNOCUOUS_SECRET_VALUES.CUSTOM_BLOB,
        },
        {
          key: "CUSTOM_DISCORD_FEED",
          before: null,
          after: INNOCUOUS_SECRET_VALUES.CUSTOM_DISCORD_FEED,
        },
        { key: "HELIUS_API_KEY", before: LEGACY_HELIUS_KEY, after: NEW_HELIUS_KEY },
      ],
      prismVersion: "0.31.2",
      snapshot: {
        ...INNOCUOUS_SECRET_VALUES,
        HELIUS_API_KEY: LEGACY_HELIUS_SECRET,
        SCAN_INTERVAL_MS: "60000",
      },
    };

    const legacyFromMemory = await runWithMemoryDb((db) =>
      Effect.gen(function* () {
        yield* db.setMetadata("config_epoch:legacy-1", JSON.stringify(legacyRecord));
        return yield* readConfigEpochs(db);
      }),
    );
    expect(legacyFromMemory).toHaveLength(1);
    const legacy = legacyFromMemory[0];
    expect(legacy?.snapshot.HELIUS_API_KEY).toBeUndefined();
    expect(legacy?.snapshot.SCAN_INTERVAL_MS).toBe("60000");
    expect(legacy?.diff.map((change) => change.key)).not.toContain("HELIUS_API_KEY");
    expect(legacy?.changedKeys).not.toContain("HELIUS_API_KEY");
    const serializedLegacy = JSON.stringify(legacy);
    for (const fragment of [
      ...INNOCUOUS_SECRET_FRAGMENTS,
      LEGACY_SK,
      "oldpassword",
      "oldsecret",
      LEGACY_HELIUS_KEY,
      NEW_HELIUS_KEY,
      LEGACY_HELIUS_SECRET,
    ]) {
      expect(serializedLegacy).not.toContain(fragment);
    }
    for (const change of legacy?.diff ?? []) {
      if (change.before !== null) expect(change.before).not.toContain("hunter2");
      if (change.after !== null) expect(change.after).not.toContain("hunter2");
    }

    const dbPath = tempDbPath();
    const setup = createDatabase(dbPath);
    setup.close();
    const sqlite = new Database(dbPath);
    try {
      sqlite
        .query("INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)")
        .run("config_epoch:legacy-1", JSON.stringify(legacyRecord), T0);
    } finally {
      sqlite.close();
    }
    const report = buildEpochAttributionReport({ kind: "sqlite", dbPath, generatedAtMs: NOW });
    expect(report.configEpochs).toHaveLength(1);
    const serializedReport = JSON.stringify(report.configEpochs[0]);
    for (const fragment of INNOCUOUS_SECRET_FRAGMENTS) {
      expect(serializedReport).not.toContain(fragment);
    }
    expect(report.configEpochs[0]?.diff.map((change) => change.key)).not.toContain(
      "HELIUS_API_KEY",
    );
  });

  it("prunes to the newest 200 config epochs and only deletes config_epoch keys", async () => {
    const outcome = await runWithMemoryDb((db) =>
      Effect.gen(function* () {
        const seedCount = 205;
        for (let i = 0; i < seedCount; i += 1) {
          const epochId = `seed-${String(i).padStart(3, "0")}`;
          yield* db.setMetadata(
            `config_epoch:${epochId}`,
            JSON.stringify({
              epochId,
              configHash: String(i).padStart(64, "0"),
              parentEpochId: i === 0 ? null : `seed-${String(i - 1).padStart(3, "0")}`,
              startedAtMs: T0 + i * HOUR,
              changedKeys: [],
              diff: [],
              prismVersion: "0.31.2",
              snapshot: { SCAN_INTERVAL_MS: String(60000 + i) },
            }),
          );
        }
        yield* db.setMetadata(
          "configXepoch:keep",
          JSON.stringify({
            epochId: "fake",
            configHash: "f".repeat(64),
            parentEpochId: null,
            startedAtMs: T0 - HOUR,
            changedKeys: [],
            diff: [],
            prismVersion: "0.31.2",
            snapshot: {},
          }),
        );
        yield* db.setMetadata("other:keep", "keep-me");
        const written = yield* recordConfigEpoch({
          db,
          snapshot: { SCAN_INTERVAL_MS: "999999" },
          prismVersion: "0.31.2",
          now: T0 + (seedCount + 10) * HOUR,
        });
        const records = yield* readConfigEpochs(db);
        return {
          written,
          records,
          keepPrefix: yield* db.getMetadata("configXepoch:keep"),
          keepOther: yield* db.getMetadata("other:keep"),
        };
      }),
    );
    expect(outcome.written).not.toBeNull();
    expect(outcome.records).toHaveLength(200);
    expect(outcome.records[0]?.epochId).toBe("seed-006");
    expect(outcome.records[199]?.epochId).toBe(outcome.written?.epochId);
    expect(outcome.keepPrefix).not.toBeNull();
    expect(outcome.keepOther).toBe("keep-me");
  });

  it("fails open without writing a root epoch when reading existing config epochs fails", async () => {
    const writes: Array<{ readonly key: string; readonly value: string }> = [];
    const failingDb: Pick<DbApi, "getMetadataByPrefix" | "setMetadata" | "deleteMetadata"> = {
      getMetadataByPrefix: () => Effect.fail(new Error("metadata read failed")),
      setMetadata: (key: string, value: string) =>
        Effect.sync(() => {
          writes.push({ key, value });
        }),
      deleteMetadata: () => Effect.void,
    };
    const result = await Effect.runPromise(
      recordConfigEpoch({
        db: failingDb,
        snapshot: { SCAN_INTERVAL_MS: "60000" },
        prismVersion: "0.31.2",
        now: T0,
      }),
    );
    expect(result).toBeNull();
    expect(writes).toEqual([]);
  });

  it("skips non-string runtime snapshot values cleanly", () => {
    // SAFETY: JSON.parse returns the object literal below; the non-string values
    // are intentional to exercise the runtime sanitizer guard.
    const dirtySnapshot = JSON.parse(
      '{"SCAN_INTERVAL_MS":"60000","BAD_NUMBER":123,"BAD_NULL":null,"BAD_OBJECT":{"nested":true}}',
    ) as Readonly<Record<string, string>>;
    const diff = computeConfigEpochDiff({}, dirtySnapshot);
    expect(diff.snapshot).toEqual({ SCAN_INTERVAL_MS: "60000" });
    expect(diff.changedKeys).toEqual(["SCAN_INTERVAL_MS"]);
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
      kind: "rows",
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
    expect(epoch?.grossFeesUsd).toBeNull();
    expect(epoch?.priceIlDragUsd).toBeNull();
    expect(epoch?.feeRetentionPct).toBeNull();
    expect(epoch?.exitTagBreakdown).toEqual([
      { tag: "volatility", count: 1, wins: 0, netPnlUsd: null, feesUsd: 0 },
    ]);
    expect(epoch?.repeatLoserPools).toEqual([]);

    const text = renderEpochAttributionReport(report);
    expect(text).toContain("net PnL n/a");
    expect(text).toContain("gross fees n/a");
    expect(text).toContain("price/IL drag n/a");
    expect(text).toContain("fee retention n/a");
    expect(text).toContain("win rate n/a");
    expect(text).not.toContain("net PnL $0.00");
    expect(text).not.toContain("gross fees $0.00");
  });

  it("attributes a close at the exact next epoch boundary to the next epoch (half-open windows)", () => {
    const cfg1 = configRecordFor({
      epochId: "cfg-1",
      startedAtMs: T0,
      snapshot: { SCAN_INTERVAL_MS: "60000" },
      previousSnapshot: {},
      parentEpochId: null,
    });
    const cfg2 = configRecordFor({
      epochId: "cfg-2",
      startedAtMs: EPOCH2_START,
      snapshot: { SCAN_INTERVAL_MS: "30000" },
      previousSnapshot: cfg1.snapshot,
      parentEpochId: cfg1.epochId,
    });
    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [deployMarker("e1", T0), deployMarker("e2", EPOCH2_START)],
      configEpochs: [cfg1, cfg2],
      positions: [
        {
          positionId: "before-boundary",
          poolAddress: "PoolA111",
          openedAtMs: T0,
          closedAtMs: EPOCH2_START - 1,
          realizedPnlUsd: 1,
          cumulativeFeesClaimedUsd: 0.1,
        },
        {
          positionId: "at-boundary",
          poolAddress: "PoolB111",
          openedAtMs: T0,
          closedAtMs: EPOCH2_START,
          realizedPnlUsd: 2,
          cumulativeFeesClaimedUsd: 0.2,
        },
      ],
      auditRows: [],
      generatedAtMs: NOW,
    });
    for (const epochs of [report.deployEpochs, report.configEpochs]) {
      expect(epochs[0]?.closedCount).toBe(1);
      expect(epochs[0]?.netPnlUsd).toBe(1);
      expect(epochs[1]?.closedCount).toBe(1);
      expect(epochs[1]?.netPnlUsd).toBe(2);
    }
  });

  // oxlint-disable-next-line complexity -- assertion bundle covering empty DB, zero fees, non-finite PnL and invalid timestamps.
  it("handles empty databases, zero gross fees, non-finite PnL and out-of-range timestamps", () => {
    const emptyDbPath = tempDbPath();
    new Database(emptyDbPath).close();
    const emptyReport = buildEpochAttributionReport({
      kind: "sqlite",
      dbPath: emptyDbPath,
      generatedAtMs: NOW,
    });
    expect(emptyReport.deployEpochs).toEqual([]);
    expect(emptyReport.configEpochs).toEqual([]);
    const emptyText = renderEpochAttributionReport(emptyReport);
    expect(emptyText).toContain("deploy epochs: 0 | config epochs: 0");
    expect(emptyText).toContain("no epochs recorded yet");

    const zeroFeeReport = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [
        deployMarker("zero-fee", T0),
        deployMarker("out-of-range", 8.64e15 + 1),
        deployMarker("non-finite-epoch", Number.NaN),
      ],
      configEpochs: [],
      positions: [
        {
          positionId: "z1",
          poolAddress: "PoolZ111",
          openedAtMs: T0,
          closedAtMs: T0 + HOUR,
          realizedPnlUsd: 5,
          cumulativeFeesClaimedUsd: 0,
        },
        {
          positionId: "z2",
          poolAddress: "PoolZ111",
          openedAtMs: T0,
          closedAtMs: T0 + 2 * HOUR,
          realizedPnlUsd: Number.NaN,
          cumulativeFeesClaimedUsd: 0.5,
        },
        {
          positionId: "z3",
          poolAddress: "PoolZ111",
          openedAtMs: T0,
          closedAtMs: T0 + 3 * HOUR,
          realizedPnlUsd: Number.POSITIVE_INFINITY,
          cumulativeFeesClaimedUsd: 0.5,
        },
      ],
      auditRows: [],
      generatedAtMs: NOW,
    });
    expect(zeroFeeReport.deployEpochs).toHaveLength(1);
    const zeroFeeEpoch = zeroFeeReport.deployEpochs[0];
    expect(zeroFeeEpoch?.epochId).toBe("zero-fee");
    expect(zeroFeeEpoch?.closedCount).toBe(3);
    expect(zeroFeeEpoch?.pricedCount).toBe(1);
    expect(zeroFeeEpoch?.unpricedCount).toBe(2);
    expect(zeroFeeEpoch?.netPnlUsd).toBe(5);
    expect(zeroFeeEpoch?.grossFeesUsd).toBe(0);
    expect(zeroFeeEpoch?.feeRetentionPct).toBeNull();
    expect(zeroFeeEpoch?.priceIlDragUsd).toBe(5);
    const zeroFeeText = renderEpochAttributionReport(zeroFeeReport);
    expect(zeroFeeText).toContain("fee retention n/a");
    expect(zeroFeeText).not.toContain("out-of-range");
    expect(zeroFeeText).not.toContain("non-finite-epoch");
    expect(zeroFeeText).not.toContain("NaN");
    expect(zeroFeeText).not.toContain("Infinity");

    const nonFiniteReport = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [deployMarker("non-finite", T0)],
      configEpochs: [],
      positions: [
        {
          positionId: "nf1",
          poolAddress: "PoolN111",
          openedAtMs: T0,
          closedAtMs: T0 + HOUR,
          realizedPnlUsd: Number.NaN,
          cumulativeFeesClaimedUsd: 1,
        },
      ],
      auditRows: [],
      generatedAtMs: NOW,
    });
    const nonFiniteEpoch = nonFiniteReport.deployEpochs[0];
    expect(nonFiniteEpoch?.pricedCount).toBe(0);
    expect(nonFiniteEpoch?.unpricedCount).toBe(1);
    expect(nonFiniteEpoch?.netPnlUsd).toBeNull();
    expect(nonFiniteEpoch?.winRatePct).toBeNull();
    expect(nonFiniteEpoch?.feeRetentionPct).toBeNull();
    const nonFiniteText = renderEpochAttributionReport(nonFiniteReport);
    expect(nonFiniteText).toContain("net PnL n/a");
    expect(nonFiniteText).not.toContain("NaN");
  });

  it("scrubs secret-shaped exit tags so bracketed secrets never survive into reports", () => {
    const secretTag = SYNTHETIC_SK;
    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [deployMarker("e1", T0)],
      configEpochs: [],
      positions: [
        {
          positionId: "p1",
          poolAddress: "PoolA111",
          openedAtMs: T0,
          closedAtMs: T0 + HOUR,
          realizedPnlUsd: 1,
          cumulativeFeesClaimedUsd: 1,
        },
      ],
      auditRows: [
        {
          positionId: "p1",
          action: "EXIT",
          reasoning: `[${secretTag}] executed`,
          timestamp: T0 + HOUR,
          executed: true,
        },
      ],
      generatedAtMs: NOW,
    });
    const tag = report.deployEpochs[0]?.exitTagBreakdown[0]?.tag;
    expect(tag).not.toContain(secretTag);
    expect(JSON.stringify(report)).not.toContain(secretTag);
    expect(renderEpochAttributionReport(report)).not.toContain(secretTag);
  });

  it("normalizes non-finite or out-of-range now/generatedAtMs and filters invalid epochs", async () => {
    const beforeRecord = Date.now();
    const recorded = await runWithMemoryDb((db) =>
      Effect.gen(function* () {
        const first = yield* recordConfigEpoch({
          db,
          snapshot: { SCAN_INTERVAL_MS: "60000" },
          prismVersion: "0.31.2",
          now: Number.NaN,
        });
        const second = yield* recordConfigEpoch({
          db,
          snapshot: { SCAN_INTERVAL_MS: "30000" },
          prismVersion: "0.31.2",
          now: 8.64e15 + 1,
        });
        return { first, second };
      }),
    );
    const afterRecord = Date.now();
    for (const record of [recorded.first, recorded.second]) {
      expect(record).not.toBeNull();
      expect(record?.startedAtMs).toBeGreaterThanOrEqual(beforeRecord);
      expect(record?.startedAtMs).toBeLessThanOrEqual(afterRecord);
      expect(record?.epochId.startsWith(`${record?.startedAtMs ?? 0}-`)).toBe(true);
    }

    const validConfig = configRecordFor({
      epochId: "cfg-valid",
      startedAtMs: T0,
      snapshot: { SCAN_INTERVAL_MS: "60000" },
      previousSnapshot: {},
      parentEpochId: null,
    });
    const invalidConfig = {
      ...configRecordFor({
        epochId: "cfg-invalid",
        startedAtMs: T0,
        snapshot: { SCAN_INTERVAL_MS: "30000" },
        previousSnapshot: validConfig.snapshot,
        parentEpochId: validConfig.epochId,
      }),
      startedAtMs: Number.NaN,
    };
    const outOfRangeConfig = {
      ...invalidConfig,
      epochId: "cfg-out-of-range",
      startedAtMs: 8.64e15 + 1,
    };
    const beforeReport = Date.now();
    const report = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [deployMarker("e1", T0), deployMarker("e2", Number.NaN)],
      configEpochs: [validConfig, invalidConfig, outOfRangeConfig],
      positions: [],
      auditRows: [],
      generatedAtMs: Number.NaN,
    });
    const afterReport = Date.now();
    expect(report.generatedAtMs).toBeGreaterThanOrEqual(beforeReport);
    expect(report.generatedAtMs).toBeLessThanOrEqual(afterReport);
    expect(report.deployEpochs.map((epoch) => epoch.epochId)).toEqual(["e1"]);
    expect(report.configEpochs.map((epoch) => epoch.epochId)).toEqual(["cfg-valid"]);

    const outOfRangeReport = buildEpochAttributionReport({
      kind: "rows",
      deployEpochs: [],
      configEpochs: [],
      positions: [],
      auditRows: [],
      generatedAtMs: 8.64e15 + 1,
    });
    expect(outOfRangeReport.generatedAtMs).toBeGreaterThanOrEqual(beforeReport);
    expect(outOfRangeReport.generatedAtMs).toBeLessThanOrEqual(afterReport);
  });

  it("skips writing a config epoch when loading the config snapshot fails", async () => {
    const writes: string[] = [];
    const db: Pick<DbApi, "getMetadataByPrefix" | "setMetadata" | "deleteMetadata"> = {
      getMetadataByPrefix: () => Effect.succeed(new Map<string, string>()),
      setMetadata: (key: string) =>
        Effect.sync(() => {
          writes.push(key);
        }),
      deleteMetadata: () => Effect.void,
    };
    const throwingResult = await Effect.runPromise(
      recordConfigEpoch({
        db,
        prismVersion: "0.31.2",
        now: T0,
        loadConfigToml: () => {
          throw new Error("config.toml unreadable");
        },
      }),
    );
    expect(throwingResult).toBeNull();
    expect(writes).toEqual([]);

    const parseErrorResult = await Effect.runPromise(
      recordConfigEpoch({
        db,
        prismVersion: "0.31.2",
        now: T0,
        loadConfigToml: () => ({
          values: new Map<string, string>(),
          warnings: ["config.toml parse failed"],
          parseError: "config.toml parse failed",
        }),
      }),
    );
    expect(parseErrorResult).toBeNull();
    expect(writes).toEqual([]);
  });

  it("throws structured EpochAttributionReadError for missing, non-file and corrupt paths", () => {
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
    const dbPath = seedAttributionDb({
      deployEpochs: [deployMarker("e1", T0)],
      configEpochs: [],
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
      wins: 2,
      netPnlUsd: 2,
      feesUsd: 0.5,
    });
    expect(epoch?.exitTagBreakdown).toContainEqual({
      tag: "unknown",
      count: 500,
      wins: 500,
      netPnlUsd: 500,
      feesUsd: 125,
    });
  });

  it("uses indexed query plans for metadata, positions and audit attribution reads", () => {
    const dbPath = seedAttributionDb({
      deployEpochs: [deployMarker("e1", T0)],
      configEpochs: [],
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
      ["config_epoch:", "config_epoch;"],
    );
    expect(metadataPlan).toContain("USING INDEX");
    expect(metadataPlan).not.toContain("SCAN metadata");

    const positionsPlan = explainQueryPlan(
      dbPath,
      `EXPLAIN QUERY PLAN SELECT position_id, pool_address,
          timestamp AS timestamp,
          COALESCE(closed_at, paper_exited_at) AS closed_at,
          realized_pnl_usd AS realized_pnl_usd,
          cumulative_fees_claimed_usd AS cumulative_fees_claimed_usd
        FROM positions
        WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
        ORDER BY COALESCE(closed_at, paper_exited_at) ASC, timestamp ASC, rowid ASC`,
    );
    expect(positionsPlan).toContain("idx_positions_closed_expr");
    expect(positionsPlan).not.toContain("USE TEMP B-TREE");

    const auditPlan = explainQueryPlan(
      dbPath,
      `EXPLAIN QUERY PLAN SELECT position_id AS position_id,
          action AS action,
          reasoning AS reasoning,
          timestamp AS timestamp,
          executed AS executed
        FROM audit
        WHERE position_id IN (?, ?) AND action = 'EXIT'`,
      ["p1", "p2"],
    );
    expect(auditPlan).toContain("idx_audit_position_id");
    expect(auditPlan).not.toContain("SCAN audit");
  });
});
