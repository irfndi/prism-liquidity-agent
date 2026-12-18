// oxlint-disable anti-slop/no-shape-in-symbol-names -- contract fixes deposit_shape_clear.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  buildSystemOneStatusSummary,
  readSystemOneReportRows,
} from "../engine/systemone-report.js";
import {
  resetSystemOneBudgetForTest,
  resetSystemOneGateForTest,
  resetSystemOneVerdictCacheForTest,
} from "../engine/systemone-gate.js";
import { resolveNormalEnterSize } from "../engine/program.js";
import { makeBinArray, makePool } from "./helpers.js";
import type { PoolMetrics } from "../engine/types.js";

const CLI = join(fileURLToPath(new URL("..", import.meta.url)), "cli", "index.ts");

function decodeBytes(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

function isolatedEnv(home: string) {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: home,
    PRISM_CONFIG_DIR: join(home, ".config", "prism"),
    PRISM_DATA_DIR: join(home, ".local", "share", "prism"),
    PRISM_INSTALL_DIR: join(home, "install"),
  })) {
    if (value !== undefined) childEnv[key] = value;
  }
  delete childEnv.SYSTEMONE_DAILY_BUDGET_USD;
  delete childEnv.SQLITE_DB_PATH;
  return childEnv;
}

function runCli(env: Record<string, string>, args: readonly string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: decodeBytes(result.stdout),
    stderr: decodeBytes(result.stderr),
  };
}

describe("readSystemOneReportRows error boundary", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-systemone-report-errors-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns empty for a missing DB or missing verdict table", () => {
    expect(readSystemOneReportRows(join(dir, "missing.db"), 0)).toEqual([]);
    const dbPath = join(dir, "no-table.db");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE other_table (id INTEGER PRIMARY KEY)");
    db.close();
    expect(readSystemOneReportRows(dbPath, 0)).toEqual([]);
  });

  it("propagates real SQLite read errors instead of returning a successful empty report", () => {
    const dbPath = join(dir, "bad-schema.db");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE systemone_verdicts (id INTEGER PRIMARY KEY)");
    db.close();
    expect(() => readSystemOneReportRows(dbPath, 0)).toThrow(/no such table|no such column/i);
  });

  it("CLI reports failure (ok:false, exit 1) on a real read error", () => {
    const dbPath = join(dir, "bad-cli.db");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE systemone_verdicts (id INTEGER PRIMARY KEY)");
    db.close();
    const home = join(dir, "home");
    const result = runCli(isolatedEnv(home), ["systemone", "report", "--json", "--db", dbPath]);
    expect(result.exitCode).toBe(1);
    // SAFETY: the CLI emits one JSON envelope; this test asserts its ok/code fields.
    const envelope = JSON.parse(result.stdout) as { readonly ok: boolean; readonly code?: string };
    expect(envelope.ok).toBe(false);
    expect(envelope.code).toBe("report_read_failed");
  });
});

describe("prism systemone report CLI options + effective budget", () => {
  let dir: string;
  let dbPath: string;
  let env: Record<string, string>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-systemone-cli-"));
    dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
    env = isolatedEnv(join(dir, "home"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function reportEnvelope(cliEnv: Record<string, string>) {
    const result = runCli(cliEnv, ["systemone", "report", "--json", "--db", dbPath]);
    if (result.exitCode !== 0) {
      return { exitCode: result.exitCode, report: null, stderr: result.stderr };
    }
    // SAFETY: the CLI emits one JSON report object; this test reads its verdicts fields.
    const parsed = JSON.parse(result.stdout) as {
      readonly report: {
        readonly verdicts: { readonly dailyBudgetUsd: number; readonly withinDailyBudget: boolean };
      };
    };
    return { exitCode: 0, report: parsed.report, stderr: result.stderr };
  }

  it("rejects explicitly invalid numeric operands instead of silently defaulting", () => {
    for (const args of [
      ["--threshold", "nonsense"],
      ["--days", "nope"],
      ["--min-samples", "-1"],
    ]) {
      const result = runCli(env, ["systemone", "report", "--db", dbPath, ...args]);
      expect(result.exitCode, args.join(" ")).not.toBe(0);
    }
  });

  it("defaults daily budget to $5 when unset/blank and preserves explicit 0 as unlimited", () => {
    const unset = reportEnvelope(env);
    expect(unset.exitCode).toBe(0);
    expect(unset.report?.verdicts.dailyBudgetUsd).toBe(5);
    expect(unset.report?.verdicts.withinDailyBudget).toBe(true);

    const blank = reportEnvelope({ ...env, SYSTEMONE_DAILY_BUDGET_USD: "   " });
    expect(blank.exitCode).toBe(0);
    expect(blank.report?.verdicts.dailyBudgetUsd).toBe(5);

    const zero = reportEnvelope({ ...env, SYSTEMONE_DAILY_BUDGET_USD: "0" });
    expect(zero.exitCode).toBe(0);
    expect(zero.report?.verdicts.dailyBudgetUsd).toBe(0);
    expect(zero.report?.verdicts.withinDailyBudget).toBe(true);
  });

  it("reads the DB sidecar override through config precedence (env > DB > default)", () => {
    const db = new Database(dbPath);
    db.run("INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)", [
      "config.SYSTEMONE_DAILY_BUDGET_USD",
      "12",
      Date.now(),
    ]);
    db.close();

    const fromDb = reportEnvelope(env);
    expect(fromDb.exitCode).toBe(0);
    expect(fromDb.report?.verdicts.dailyBudgetUsd).toBe(12);

    const envWins = reportEnvelope({ ...env, SYSTEMONE_DAILY_BUDGET_USD: "3" });
    expect(envWins.exitCode).toBe(0);
    expect(envWins.report?.verdicts.dailyBudgetUsd).toBe(3);
  });
});

describe("System One DB stats + status summary", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-systemone-dbstats-"));
    dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("counts only provider-attempted non-cached rows in callsToday/spend", async () => {
    const baseRecord = {
      timestamp: Date.now(),
      cycleId: "cycle-stats",
      poolAddress: "PoolStats11111111111111111111111111111111111",
      positionId: null,
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      contractVersion: "2026-12-18.v2",
      statsSource: "datapi",
      feesMeasured: true,
      cacheAgeMs: null,
      judgmentsJson: "{}",
      estimatedCostUsd: 0.001,
      halveApplied: false,
      stressScore: null,
      threshold: null,
    };
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const save = db.saveSystemOneVerdict;
      const stats = db.getSystemOneDailyStats;
      if (save === undefined || stats === undefined) throw new Error("missing db methods");
      yield* save({
        ...baseRecord,
        fromCache: false,
        failure: null,
        providerAttempted: true,
      });
      yield* save({
        ...baseRecord,
        fromCache: false,
        failure: "budget",
        estimatedCostUsd: null,
        providerAttempted: false,
      });
      yield* save({
        ...baseRecord,
        fromCache: true,
        failure: null,
        estimatedCostUsd: 0.5,
        providerAttempted: true,
      });
      return yield* stats(0);
    });
    const result = await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));
    expect(result.calls).toBe(1);
    expect(result.estimatedSpendUsd).toBeCloseTo(0.001, 10);
  });

  it("reports null breaker state as unknown rather than closed", () => {
    const summary = buildSystemOneStatusSummary({
      enabled: true,
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      callsToday: 2,
      estimatedSpendUsd: 0.01,
      breakerOpen: null,
    });
    expect(summary.breakerOpen).toBeNull();
    expect(
      buildSystemOneStatusSummary({
        enabled: true,
        provider: "cloudflare-workers-ai",
        model: "clef-2",
        callsToday: 2,
        estimatedSpendUsd: 0.01,
        breakerOpen: false,
      }).breakerOpen,
    ).toBe(false);
  });
});

describe("resolveNormalEnterSize failed refresh fallback", () => {
  beforeEach(() => {
    resetSystemOneGateForTest();
    resetSystemOneBudgetForTest();
    resetSystemOneVerdictCacheForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSystemOneGateForTest();
    resetSystemOneBudgetForTest();
    resetSystemOneVerdictCacheForTest();
  });

  // oxlint-disable-next-line complexity -- fixture setup + cached/fresh sizing assertions in one scenario.
  it("keeps the cached sizing judgment when a fresh re-consult fails and tracks the failure separately", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream down", { status: 500 }));
    const pool = makePool({ address: "PoolRefreshFail11111111111111111111111111111" });
    const metrics: PoolMetrics = {
      pool,
      binArray: makeBinArray(),
      tvlVelocity: 0,
      feeIlRatio: 2,
      volumeAuthenticity: 0.9,
      binUtilization: 0.5,
      provenance: "datapi",
      binUtilizationKnown: true,
      farmAprPct: null,
      netDriftBins: 2,
    };
    const cachedJudgments = {
      depositPick: "curve",
      depositConfidence: 0.8,
      depositShapeClearNoul: 0.7,
      toxicFlowNoul: 0.1,
      recoveryHoldNoul: 0.8,
      oorMeanRevertNoul: 0.7,
      drainRiskNoul: 0.5,
      washManipulationNoul: 0.1,
      spikeExhaustionNoul: 0.1,
      regimeStressNoul: 0.5,
      rotationWorthChurnNoul: 0.2,
      tokenLegitAmbiguousNoul: 0.7,
      proposalSanityNoul: 0.8,
      alertSeverity: "info",
      ok: true,
      failure: null,
      estimatedCostUsd: 0.001,
      providerAttempted: true,
    } as const;
    const result = await Effect.runPromise(
      resolveNormalEnterSize({
        poolAddress: pool.address,
        pool,
        metrics,
        volatilityStddev: 1,
        netDriftBins: 2,
        recentBinCount: 4,
        fullSizeUsd: 100,
        systemOneConsult: { fromCache: true },
        systemOneJudgments: cachedJudgments,
        paperTrading: true,
        halveEnabled: true,
        threshold: 0.35,
        systemOneConfig: {
          systemOneEnabled: true,
          systemOneProvider: "cloudflare-workers-ai",
          systemOneModel: "clef-2",
          cloudflareAccountId: "acct",
          cloudflareApiToken: "tok",
        },
        checkExpectedProfit: () => Effect.succeed(false),
      }),
    );
    expect(result).not.toBeNull();
    expect(result?.halved).toBe(true);
    expect(result?.positionSizeUsd).toBe(50);
    expect(result?.judgments?.regimeStressNoul).toBe(0.5);
    expect(result?.consultedFresh).toBe(false);
    expect(result?.failedRefreshJudgments?.ok).toBe(false);
    expect(result?.failedRefreshJudgments?.failure).toBe("error");
    expect(result?.failedRefreshJudgments?.providerAttempted).toBe(true);
  });
});
