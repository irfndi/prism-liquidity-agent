import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase } from "../engine/db.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";
import {
  DEFAULT_PROMOTION_THRESHOLDS,
  evaluatePromotionReadiness,
  loadPromotionReadinessInput,
  type PromotionClosedPosition,
  type PromotionReadinessInput,
  type PromotionThresholds,
} from "../engine/promotion-readiness.js";

const SCRIPT = join(
  fileURLToPath(new URL("..", import.meta.url)),
  "scripts",
  "promote-readiness.ts",
);
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const NOW = T0 + 10 * DAY;

function position(
  overrides: Partial<PromotionClosedPosition> & { readonly positionId: string },
): PromotionClosedPosition {
  return {
    openedAt: T0,
    closedAt: T0 + DAY,
    isLive: true,
    depositedUsd: 100,
    realizedPnlUsd: 1,
    auditStatus: "ok",
    economic: true,
    positionMode: "normal",
    ...overrides,
  };
}

function inputWith(
  positions: readonly PromotionClosedPosition[],
  overrides: Partial<PromotionReadinessInput> = {},
): PromotionReadinessInput {
  return {
    sourceReadable: true,
    sourceReason: null,
    binaryVersion: "0.23.2",
    maxSupportedSchemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
    schema: {
      schemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      userVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      integrityOk: true,
      requiredTablesPresent: true,
      missingTables: [],
    },
    positions,
    auditCounts: { ok: positions.length, drift: 0, unpriced: 0, rentUnaccounted: 0 },
    ...overrides,
  };
}

function passingThresholds(overrides: Partial<PromotionThresholds> = {}): PromotionThresholds {
  return {
    minLiveDays: 2,
    minPricedCloses: 3,
    minProfitFactor: 2,
    maxDrawdownPct: 2,
    minMeanNetPnlUsd: 1,
    ...overrides,
  };
}

function insertCleanClose(
  db: Database,
  spec: {
    readonly id: string;
    readonly openedAt: number;
    readonly closedAt: number;
    readonly deposited: number;
    readonly realized: number;
    readonly entryOverhead?: number;
    readonly exitValue?: number;
    readonly paper?: boolean;
  },
): void {
  const pubkey = spec.paper === true ? null : `pubkey-${spec.id}`;
  db.run(
    `INSERT INTO positions (
       position_id, pool_address, position_pubkey, deposited_usd, current_value_usd,
       timestamp, closed_at, realized_pnl_usd, entry_overhead_usd, position_mode,
       cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'normal', 0, 0)`,
    [
      spec.id,
      `PoolReadiness${spec.id}`,
      pubkey,
      spec.deposited,
      spec.deposited,
      spec.openedAt,
      spec.closedAt,
      spec.realized,
      spec.entryOverhead ?? 0.05,
    ],
  );
  db.run(
    `INSERT INTO position_events (
       id, pool_address, position_pubkey, event, value_usd, fees_usd, metadata, created_at, position_id
     ) VALUES (?, ?, ?, 'EXIT', ?, 0, '{}', ?, ?)`,
    [
      `exit-${spec.id}`,
      `PoolReadiness${spec.id}`,
      pubkey,
      spec.exitValue ?? spec.deposited + spec.realized,
      spec.closedAt,
      spec.id,
    ],
  );
}

describe("promotion readiness pure gate", () => {
  it("computes exact live days, PF, drawdown and passes when every gate holds", () => {
    const positions = [
      position({ positionId: "a", openedAt: T0, closedAt: T0 + DAY, realizedPnlUsd: 10 }),
      position({ positionId: "b", openedAt: T0 + DAY, closedAt: T0 + 2 * DAY, realizedPnlUsd: -5 }),
      position({
        positionId: "c",
        openedAt: T0 + 2 * DAY,
        closedAt: T0 + 3 * DAY,
        realizedPnlUsd: 6,
      }),
      // Paper rows never count toward live graduation metrics.
      position({
        positionId: "paper-1",
        isLive: false,
        closedAt: T0 + 3 * DAY,
        realizedPnlUsd: 1000,
      }),
    ];
    const report = evaluatePromotionReadiness(inputWith(positions), passingThresholds(), NOW);
    expect(report.ready).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.code).toBeNull();
    expect(report.metrics.liveDays).toBeCloseTo(3, 12);
    expect(report.metrics.livePositions).toBe(3);
    expect(report.metrics.pricedCloses).toBe(3);
    expect(report.metrics.netPnlUsd).toBeCloseTo(11, 12);
    expect(report.metrics.meanNetPnlUsd).toBeCloseTo(11 / 3, 12);
    expect(report.metrics.grossWinsUsd).toBeCloseTo(16, 12);
    expect(report.metrics.grossLossesUsd).toBeCloseTo(5, 12);
    expect(report.metrics.profitFactor).toBeCloseTo(16 / 5, 12);
    expect(report.metrics.maxDrawdownUsd).toBeCloseTo(5, 12);
    expect(report.metrics.maxDrawdownPct).toBeCloseTo((5 / 300) * 100, 12);
    expect(report.failures).toEqual([]);
    expect(report.checks.every((check) => check.pass)).toBe(true);
  });

  it("fails closed on each threshold, audit, schema, binary, and source condition", () => {
    const positions = [
      position({ positionId: "a", realizedPnlUsd: 10 }),
      position({ positionId: "b", closedAt: T0 + 2 * DAY, realizedPnlUsd: -5 }),
      position({ positionId: "c", closedAt: T0 + 3 * DAY, realizedPnlUsd: 6 }),
    ];
    const base = inputWith(positions);
    const failed = (
      input: PromotionReadinessInput,
      thresholds = passingThresholds(),
    ): readonly string[] => evaluatePromotionReadiness(input, thresholds, NOW).failures;

    expect(failed(base, passingThresholds({ minLiveDays: 5 })).join(" ")).toContain("live_days");
    expect(failed(base, passingThresholds({ minPricedCloses: 4 })).join(" ")).toContain(
      "priced_closes",
    );
    expect(failed(base, passingThresholds({ minProfitFactor: 4 })).join(" ")).toContain(
      "profit_factor",
    );
    expect(failed(base, passingThresholds({ maxDrawdownPct: 1 })).join(" ")).toContain(
      "max_drawdown",
    );
    expect(failed(base, passingThresholds({ minMeanNetPnlUsd: 5 })).join(" ")).toContain(
      "mean_net_pnl",
    );
    expect(
      failed({ ...base, auditCounts: { ok: 2, drift: 1, unpriced: 0, rentUnaccounted: 0 } }).join(
        " ",
      ),
    ).toContain("audit_drift_zero");
    expect(
      failed({ ...base, auditCounts: { ok: 2, drift: 0, unpriced: 0, rentUnaccounted: 1 } }).join(
        " ",
      ),
    ).toContain("audit_rent_unaccounted_zero");
    expect(
      failed({
        ...base,
        schema: { ...base.schema, schemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION + 1 },
      }).join(" "),
    ).toContain("schema_compatibility");
    expect(failed({ ...base, schema: { ...base.schema, integrityOk: false } }).join(" ")).toContain(
      "schema_compatibility",
    );
    expect(failed({ ...base, binaryVersion: "not-a-version" }).join(" ")).toContain(
      "binary_version",
    );
    expect(
      failed({ ...base, sourceReadable: false, sourceReason: "database not found" }).join(" "),
    ).toContain("source_readable");

    const defaultReport = evaluatePromotionReadiness(base, DEFAULT_PROMOTION_THRESHOLDS, NOW);
    expect(defaultReport.ready).toBe(false);
    expect(defaultReport.failures.join(" ")).toContain("priced_closes");
  });

  it("treats all-win PF as unbounded rather than failing on a missing ratio", () => {
    const positions = [
      position({ positionId: "a", realizedPnlUsd: 10 }),
      position({ positionId: "b", closedAt: T0 + 2 * DAY, realizedPnlUsd: 5 }),
      position({ positionId: "c", closedAt: T0 + 3 * DAY, realizedPnlUsd: 2 }),
    ];
    const report = evaluatePromotionReadiness(
      inputWith(positions, { auditCounts: { ok: 3, drift: 0, unpriced: 0, rentUnaccounted: 0 } }),
      passingThresholds({ minProfitFactor: 1.1 }),
      NOW,
    );
    expect(report.metrics.profitFactor).toBeNull();
    expect(report.metrics.profitFactorUnbounded).toBe(true);
    expect(report.ready).toBe(true);
  });
});

describe("promotion readiness SQLite loader + CLI", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-promotion-readiness-"));
    dbPath = join(dir, "prism.db");
    const db = createDatabase(dbPath);
    try {
      insertCleanClose(db, {
        id: "live-1",
        openedAt: T0,
        closedAt: T0 + DAY,
        deposited: 100,
        realized: 5,
      });
      insertCleanClose(db, {
        id: "live-2",
        openedAt: T0 + 2 * DAY,
        closedAt: T0 + 4 * DAY,
        deposited: 100,
        realized: -1,
      });
    } finally {
      db.close();
    }
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads the ledger, reuses audit-pnl, and passes under overridden thresholds", () => {
    const input = loadPromotionReadinessInput(dbPath, "0.23.2");
    expect(input.sourceReadable).toBe(true);
    expect(input.schema.schemaVersion).toBe(MAX_SUPPORTED_DB_MIGRATION_VERSION);
    expect(input.schema.integrityOk).toBe(true);
    expect(input.positions.length).toBe(2);
    expect(input.auditCounts).toEqual({ ok: 2, drift: 0, unpriced: 0, rentUnaccounted: 0 });
    const report = evaluatePromotionReadiness(
      input,
      {
        minLiveDays: 1,
        minPricedCloses: 2,
        minProfitFactor: 1,
        maxDrawdownPct: 100,
        minMeanNetPnlUsd: 0,
      },
      NOW,
    );
    expect(report.ready).toBe(true);
    expect(report.metrics.profitFactor).toBeCloseTo(5, 12);
    expect(report.metrics.liveDays).toBeCloseTo(4, 12);
  });

  it("fails on audit drift and rent-unaccounted rows", () => {
    const db = new Database(dbPath);
    insertCleanClose(db, {
      id: "drift-1",
      openedAt: T0 + 5 * DAY,
      closedAt: T0 + 6 * DAY,
      deposited: 100,
      realized: 10,
      exitValue: 105,
    });
    insertCleanClose(db, {
      id: "rent-1",
      openedAt: T0 + 5 * DAY,
      closedAt: T0 + 6 * DAY,
      deposited: 100,
      realized: 2,
      entryOverhead: 0,
    });
    db.close();
    const input = loadPromotionReadinessInput(dbPath, "0.23.2");
    expect(input.auditCounts.drift).toBe(1);
    expect(input.auditCounts.rentUnaccounted).toBe(1);
    const report = evaluatePromotionReadiness(
      input,
      {
        minLiveDays: 1,
        minPricedCloses: 2,
        minProfitFactor: 1,
        maxDrawdownPct: 100,
        minMeanNetPnlUsd: 0,
      },
      NOW,
    );
    expect(report.ready).toBe(false);
    expect(report.failures.join(" ")).toContain("audit_drift_zero");
    expect(report.failures.join(" ")).toContain("audit_rent_unaccounted_zero");
  });

  it("CLI emits JSON/human output and exit code reflects readiness", () => {
    const env = { ...process.env, NO_COLOR: "1" };
    const ready = Bun.spawnSync(
      [
        process.execPath,
        SCRIPT,
        "--db",
        dbPath,
        "--json",
        "--min-live-days",
        "1",
        "--min-priced-closes",
        "2",
        "--min-profit-factor",
        "1",
        "--max-drawdown-pct",
        "100",
        "--min-mean-pnl-usd",
        "0",
        "--now-ms",
        String(NOW),
      ],
      { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(ready.exitCode).toBe(0);
    // SAFETY: the CLI emits one JSON readiness report object.
    const parsed = JSON.parse(new TextDecoder().decode(ready.stdout)) as {
      readonly ready: boolean;
      readonly metrics: { readonly pricedCloses: number };
    };
    expect(parsed.ready).toBe(true);
    expect(parsed.metrics.pricedCloses).toBe(2);

    const notReady = Bun.spawnSync([process.execPath, SCRIPT, "--db", dbPath, "--json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    expect(notReady.exitCode).toBe(1);
    // SAFETY: the CLI emits one JSON readiness report object.
    const defaultParsed = JSON.parse(new TextDecoder().decode(notReady.stdout)) as {
      readonly ready: boolean;
      readonly failures: readonly string[];
    };
    expect(defaultParsed.ready).toBe(false);
    expect(defaultParsed.failures.join(" ")).toContain("priced_closes");

    const human = Bun.spawnSync(
      [
        process.execPath,
        SCRIPT,
        "--db",
        dbPath,
        "--min-live-days",
        "1",
        "--min-priced-closes",
        "2",
        "--min-profit-factor",
        "1",
        "--max-drawdown-pct",
        "100",
      ],
      { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(human.exitCode).toBe(0);
    expect(new TextDecoder().decode(human.stdout)).toContain("READY");

    const invalid = Bun.spawnSync(
      [process.execPath, SCRIPT, "--db", dbPath, "--json", "--min-live-days", "abc"],
      { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(invalid.exitCode).toBe(1);
  });

  it("missing DB fails closed as unreadable", () => {
    const input = loadPromotionReadinessInput(join(dir, "missing.db"), "0.23.2");
    expect(input.sourceReadable).toBe(false);
    const report = evaluatePromotionReadiness(input, DEFAULT_PROMOTION_THRESHOLDS, NOW);
    expect(report.ready).toBe(false);
    expect(report.code).toBe("db_unavailable");
  });
});
