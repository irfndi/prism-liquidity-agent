// oxlint-disable anti-slop/no-shape-in-symbol-names -- contract fixes deposit_shape_clear.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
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
  readSystemOneReportReservations,
  readSystemOneReportRows,
  type SystemOneReportVerdictRow,
} from "../engine/systemone-report.js";
import { systemOneBreakerStateKeyForConfig } from "../engine/cycle/systemone-runtime.js";
import {
  persistedSystemOneBreakerOpen,
  resetSystemOneBudgetForTest,
  resetSystemOneGateForTest,
  resetSystemOneVerdictCacheForTest,
  systemOneCacheKey,
  systemOneCachedVerdictWithAge,
  systemOneStoreVerdict,
} from "../engine/systemone-gate.js";
import { buildSystemOneReportKernel } from "../engine/systemone-report-kernel.js";
import { resolveSystemOneNormalEnterSize } from "../engine/cycle/systemone-plugin.js";
import { resolveSystemOneTarget } from "../engine/systemone-service.js";
import { SYSTEMONE_CONTRACT_VERSION } from "../engine/systemone-contract.js";
import { isolateSystemOneEnv, makeBinArray, makePool, makePosition } from "./helpers.js";
import type { PoolMetrics } from "../engine/types.js";

const CLI = join(fileURLToPath(new URL("..", import.meta.url)), "cli", "index.ts");

let restoreSystemOneEnv: (() => void) | undefined;

beforeEach(() => {
  restoreSystemOneEnv = isolateSystemOneEnv();
});

afterEach(() => {
  restoreSystemOneEnv?.();
  restoreSystemOneEnv = undefined;
});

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

  it("rejects lookbacks beyond the verdict retention window", () => {
    const result = runCli(env, ["systemone", "report", "--db", dbPath, "--days", "120"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("90");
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
      contractVersion: "2026-12-20.v3",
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

  it("counts a batched request once in callsToday while summing split spend", async () => {
    const baseRecord = {
      timestamp: Date.now(),
      budgetReservedAtMs: Date.now() - 1_000,
      cycleId: "cycle-batch",
      positionId: null,
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      contractVersion: "2026-12-20.v3",
      statsSource: "datapi",
      feesMeasured: true,
      fromCache: false,
      cacheAgeMs: null,
      judgmentsJson: "{}",
      failure: null,
      halveApplied: false,
      stressScore: null,
      threshold: null,
      providerAttempted: true,
    };
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const save = db.saveSystemOneVerdict;
      const stats = db.getSystemOneDailyStats;
      const verdicts = db.getSystemOneVerdicts;
      if (save === undefined || stats === undefined || verdicts === undefined) {
        throw new Error("missing db methods");
      }
      yield* save({
        ...baseRecord,
        poolAddress: "PoolBatchStats1111111111111111111111111111",
        requestId: "batch-request-1",
        estimatedCostUsd: 0.002,
      });
      yield* save({
        ...baseRecord,
        poolAddress: "PoolBatchStats2111111111111111111111111111",
        requestId: "batch-request-1",
        estimatedCostUsd: 0.003,
      });
      yield* save({
        ...baseRecord,
        poolAddress: "PoolSingleStats111111111111111111111111111",
        requestId: "single-request-1",
        estimatedCostUsd: 0.001,
      });
      return { stats: yield* stats(0), verdicts: yield* verdicts(0) };
    });
    const result = await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));
    expect(result.stats.calls).toBe(2);
    expect(result.stats.estimatedSpendUsd).toBeCloseTo(0.006, 10);
    expect(result.verdicts[0]?.requestId).toBe("batch-request-1");
    expect(result.verdicts[0]?.budgetReservedAtMs).toBe(baseRecord.budgetReservedAtMs);
  });

  it("charges daily spend on the reservation timestamp across UTC midnight", async () => {
    const nowMs = Date.parse("2026-12-20T00:30:00.000Z");
    const dayStart = Date.parse("2026-12-20T00:00:00.000Z");
    const reservedYesterday = nowMs - 45 * 60_000;
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const save = db.saveSystemOneVerdict;
      const stats = db.getSystemOneDailyStats;
      if (save === undefined || stats === undefined) throw new Error("missing db methods");
      yield* save({
        timestamp: nowMs,
        budgetReservedAtMs: reservedYesterday,
        requestId: "midnight-request",
        cycleId: "cycle-midnight",
        poolAddress: "PoolMidnight111111111111111111111111111111",
        positionId: null,
        provider: "cloudflare-workers-ai",
        model: "clef-2",
        contractVersion: "2026-12-20.v3",
        statsSource: "datapi",
        feesMeasured: true,
        fromCache: false,
        cacheAgeMs: null,
        judgmentsJson: "{}",
        failure: null,
        estimatedCostUsd: 0.25,
        halveApplied: false,
        stressScore: null,
        threshold: null,
        providerAttempted: true,
      });
      return {
        today: yield* stats(dayStart),
        window: yield* stats(0),
      };
    });
    const result = await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));
    expect(result.today.calls).toBe(0);
    expect(result.today.estimatedSpendUsd).toBe(0);
    expect(result.window.calls).toBe(1);
    expect(result.window.estimatedSpendUsd).toBeCloseTo(0.25, 10);

    const rows = readSystemOneReportRows(dbPath, 0);
    const report = await buildSystemOneReportKernel(rows, {
      days: 1,
      minSamples: 1,
      threshold: 0.35,
      dailyBudgetUsd: 5,
      nowMs,
    });
    expect(report.verdicts.estimatedSpendUsd).toBeCloseTo(0.25, 10);
    expect(report.verdicts.spendTodayUsd).toBe(0);
  });

  it("projects closed PnL observations newest-first", async () => {
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const observations = db.getClosedPnlObservations;
      if (observations === undefined) throw new Error("missing projected read");
      yield* db.savePosition(
        makePosition({
          positionId: "obs-old",
          poolAddress: "PoolObsOld1111111111111111111111111111111",
        }),
      );
      yield* db.closePosition("obs-old", -2);
      yield* db.savePosition(
        makePosition({
          positionId: "obs-new",
          poolAddress: "PoolObsNew1111111111111111111111111111111",
        }),
      );
      yield* db.closePosition("obs-new", 3);
      return yield* observations();
    });
    const rows = await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      positionId: "obs-new",
      poolAddress: "PoolObsNew1111111111111111111111111111111",
      realizedPnlUsd: 3,
    });
    expect(rows[1]).toMatchObject({ positionId: "obs-old", realizedPnlUsd: -2 });
  });

  it("aggregates both legs of a linked paper ladder pair as one outcome", async () => {
    const pairId = "paper-pool-ladder-pair-1";
    const now = Date.now();
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const saveVerdict = db.saveSystemOneVerdict;
      const link = db.linkSystemOneVerdictsToPosition;
      if (saveVerdict === undefined || link === undefined) throw new Error("missing db methods");
      yield* db.savePosition(
        makePosition({
          positionId: "paper-pool-ladder-tight",
          poolAddress: "PoolLadder1111111111111111111111111111111111",
          depositedUsd: 50,
          realizedPnlUsd: 12,
          realizedPnlSol: 0.01,
          timestamp: now - 3_600_000,
          closedAt: now - 60_000,
          paperExitedAt: now - 60_000,
        }),
      );
      yield* db.savePosition(
        makePosition({
          positionId: "paper-pool-ladder-wide",
          poolAddress: "PoolLadder1111111111111111111111111111111111",
          depositedUsd: 50,
          realizedPnlUsd: -20,
          realizedPnlSol: -0.02,
          timestamp: now - 3_600_000,
          closedAt: now - 30_000,
          paperExitedAt: now - 30_000,
        }),
      );
      yield* db.savePositionEvent({
        id: "enter-tight",
        poolAddress: "PoolLadder1111111111111111111111111111111111",
        positionPubKey: null,
        positionId: "paper-pool-ladder-tight",
        event: "ENTER",
        valueUsd: 50,
        feesUsd: null,
        price: 1,
        metadata: { ladder: "tight", pairId },
        createdAt: now - 3_600_000,
      });
      yield* db.savePositionEvent({
        id: "enter-wide",
        poolAddress: "PoolLadder1111111111111111111111111111111111",
        positionPubKey: null,
        positionId: "paper-pool-ladder-wide",
        event: "ENTER",
        valueUsd: 50,
        feesUsd: null,
        price: 1,
        metadata: { ladder: "wide", pairId },
        createdAt: now - 3_600_000,
      });
      const verdictId = yield* saveVerdict({
        timestamp: now - 2_000,
        cycleId: "cycle-ladder",
        poolAddress: "PoolLadder1111111111111111111111111111111111",
        positionId: null,
        provider: "cloudflare-workers-ai",
        model: "clef-2",
        contractVersion: "2026-12-20.v3",
        statsSource: "datapi",
        feesMeasured: true,
        fromCache: false,
        cacheAgeMs: null,
        judgmentsJson: "{}",
        failure: null,
        estimatedCostUsd: 0.001,
        halveApplied: false,
        stressScore: 0.5,
        threshold: 0.35,
        providerAttempted: true,
      });
      yield* link({
        verdictId,
        positionId: "paper-pool-ladder-tight",
        ladderPairId: pairId,
      });
    });
    await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));
    const rows = readSystemOneReportRows(dbPath, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.position?.realizedPnlUsd).toBeCloseTo(-8, 10);
    expect(rows[0]?.position?.realizedPnlSol).toBeCloseTo(-0.01, 10);
    expect(rows[0]?.position?.depositedUsd).toBe(100);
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
      resolveSystemOneNormalEnterSize({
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

  it("keeps an unexpired successful cache entry when the ENTER refresh fails", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream down", { status: 500 }));
    const pool = makePool({ address: "PoolRefreshPreserve111111111111111111111111" });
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
    const config = {
      systemOneEnabled: true,
      systemOneProvider: "cloudflare-workers-ai",
      systemOneModel: "clef-2",
      cloudflareAccountId: "acct",
      cloudflareApiToken: "tok",
    } as const;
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
    const target = resolveSystemOneTarget(config);
    const cacheKey = systemOneCacheKey({
      provider: target.provider,
      model: target.model,
      contractVersion: SYSTEMONE_CONTRACT_VERSION,
      poolAddress: pool.address,
      statsSource: pool.statsSource,
      netDriftBins: 2,
      volatilityStddev: 1,
      binUtilizationKnown: true,
      feeIlRatioKnown: true,
      volumeAuthenticityKnown: true,
      oorState: null,
    });
    const startedAt = Date.now();
    systemOneStoreVerdict(cacheKey, cachedJudgments, startedAt);
    const result = await Effect.runPromise(
      resolveSystemOneNormalEnterSize({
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
        systemOneConfig: config,
        checkExpectedProfit: () => Effect.succeed(false),
      }),
    );
    expect(result?.halved).toBe(true);
    expect(result?.failedRefreshJudgments?.ok).toBe(false);
    const preserved = systemOneCachedVerdictWithAge(cacheKey, Date.now(), 45 * 60_000);
    expect(preserved?.judgments.ok).toBe(true);
    expect(preserved?.judgments.regimeStressNoul).toBe(0.5);
  });
});

describe("System One report provider/model breakdown + filter (mixed Clef-2/Gemini history)", () => {
  const FIXED_NOW = Date.parse("2026-12-20T12:00:00.000Z");

  function verdictRow(overrides: Partial<SystemOneReportVerdictRow>): SystemOneReportVerdictRow {
    return {
      id: 1,
      timestamp: FIXED_NOW - 60_000,
      poolAddress: "PoolMixed1111111111111111111111111111111111",
      positionId: null,
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      contractVersion: "2026-12-20.v3",
      fromCache: false,
      failure: null,
      estimatedCostUsd: 0.001,
      judgmentsJson: JSON.stringify({ regimeStressNoul: 0.9 }),
      stressScore: 0.9,
      threshold: 0.35,
      halveApplied: false,
      position: null,
      ...overrides,
    };
  }

  // Scaled-down mirror of the field history: a discontinued provider with
  // failures + local skips, and the active provider with only successes.
  function mixedRows(): ReadonlyArray<SystemOneReportVerdictRow> {
    return [
      verdictRow({ id: 1, requestId: "clef-req-1" }),
      verdictRow({ id: 2, requestId: "clef-req-2", failure: "rate_limited" }),
      verdictRow({ id: 3, providerAttempted: false, failure: "budget" }),
      verdictRow({ id: 4, fromCache: true, estimatedCostUsd: 0.5 }),
      verdictRow({
        id: 5,
        provider: "opencode-go",
        model: "gemini-decision-2",
        requestId: "gem-req-1",
        estimatedCostUsd: 0.002,
        stressScore: 0.1,
      }),
      verdictRow({
        id: 6,
        provider: "opencode-go",
        model: "gemini-decision-2",
        fromCache: true,
        estimatedCostUsd: 0.5,
        stressScore: 0.1,
      }),
      verdictRow({
        id: 7,
        provider: "opencode-go",
        model: "gemini-decision-2",
        requestId: "gem-req-2",
        estimatedCostUsd: 0.002,
        positionId: "pos-gemini-closed",
        position: {
          realizedPnlUsd: -5,
          realizedPnlSol: -0.01,
          openedAt: FIXED_NOW - 3_600_000,
          closedAt: FIXED_NOW - 60_000,
          exitReason: null,
          positionMode: null,
          depositedUsd: 100,
        },
      }),
    ];
  }

  const mixedReservations = [
    { requestId: "clef-req-1", reservedAtMs: FIXED_NOW - 120_000, estimatedCostUsd: 0.01 },
    { requestId: "clef-req-2", reservedAtMs: FIXED_NOW - 110_000, estimatedCostUsd: 0.01 },
    { requestId: "gem-req-1", reservedAtMs: FIXED_NOW - 100_000, estimatedCostUsd: 0.02 },
    { requestId: "gem-req-2", reservedAtMs: FIXED_NOW - 90_000, estimatedCostUsd: 0.02 },
    { requestId: "orphan-req", reservedAtMs: FIXED_NOW - 80_000, estimatedCostUsd: 0.03 },
  ];

  async function buildMixed(extra: { readonly provider?: string; readonly model?: string } = {}) {
    return buildSystemOneReportKernel(mixedRows(), {
      days: 30,
      minSamples: 30,
      threshold: 0.35,
      dailyBudgetUsd: 5,
      nowMs: FIXED_NOW,
      reservations: mixedReservations,
      configuredProvider: "opencode-go",
      configuredModel: "gemini-decision-2",
      ...extra,
    });
  }

  it("keeps the aggregate unchanged and attributes failures/skips/cache to their own provider", async () => {
    const report = await buildMixed();
    expect(report.verdicts.total).toBe(6);
    // Cached rows carry failure=null, so they count toward ok (5 ok + 1 failed).
    expect(report.verdicts.ok).toBe(5);
    expect(report.verdicts.failed).toBe(1);
    expect(report.verdicts.localSkips).toBe(1);
    expect(report.verdicts.cacheHits).toBe(2);
    expect(report.verdicts.estimatedSpendUsd).toBeCloseTo(0.09, 10);
    expect(report.filter).toEqual({ provider: null, model: null });
    expect(report.configured).toEqual({ provider: "opencode-go", model: "gemini-decision-2" });
    expect(report.cache.persistedCacheHits).toBe(2);
    expect(report.cache.note).toContain("not persisted");

    const clef = report.providers.byProviderModel.find(
      (entry) => entry.provider === "cloudflare-workers-ai",
    );
    expect(clef).toMatchObject({
      model: "clef-2",
      total: 3,
      ok: 2,
      failed: 1,
      localSkips: 1,
      cacheHits: 1,
      halveApplied: 0,
    });
    expect(clef?.failureRate).toBeCloseTo(1 / 3, 10);
    expect(clef?.estimatedSpendUsd).toBeCloseTo(0.02, 10);

    const gemini = report.providers.byProviderModel.find(
      (entry) => entry.provider === "opencode-go",
    );
    expect(gemini).toMatchObject({
      model: "gemini-decision-2",
      total: 3,
      ok: 3,
      failed: 0,
      localSkips: 0,
      cacheHits: 1,
    });
    expect(gemini?.failureRate).toBe(0);
    expect(gemini?.estimatedSpendUsd).toBeCloseTo(0.04, 10);
    expect(gemini?.closedLinkedSamples).toBe(1);

    // Per-provider aggregate mirrors the single-model entries; the orphan
    // reservation (no verdict rows) is unattributed, never double-counted.
    expect(report.providers.byProvider).toHaveLength(2);
    expect(report.providers.byProvider[0]?.model).toBeNull();
    expect(report.providers.unattributedSpendUsd).toBeCloseTo(0.03, 10);
    const breakdownSpend = report.providers.byProvider.reduce(
      (sum, entry) => sum + entry.estimatedSpendUsd,
      0,
    );
    expect(breakdownSpend + report.providers.unattributedSpendUsd).toBeCloseTo(
      report.verdicts.estimatedSpendUsd,
      10,
    );
  });

  it("scopes every aggregate + spend to the filtered provider (Gemini reads 17/17-ok clean)", async () => {
    const report = await buildMixed({ provider: "opencode-go" });
    expect(report.filter.provider).toBe("opencode-go");
    expect(report.verdicts).toMatchObject({ total: 3, ok: 3, failed: 0, localSkips: 0 });
    expect(report.verdicts.failureRate).toBe(0);
    expect(report.verdicts.cacheHits).toBe(1);
    // Orphan reservation excluded: unattributable under a filter.
    expect(report.verdicts.estimatedSpendUsd).toBeCloseTo(0.04, 10);
    expect(report.providers.unattributedSpendUsd).toBe(0);
    expect(report.providers.byProviderModel).toHaveLength(1);
    expect(report.providers.byProviderModel[0]?.provider).toBe("opencode-go");
    // Coverage/expectancy follow the same scope.
    expect(report.coverage.closedLinked).toBe(1);
    expect(report.expectancy.high.count).toBe(1);
    expect(report.expectancy.low.count).toBe(0);
  });

  it("supports model-only and provider+model filters, and empty matches degrade to nulls", async () => {
    const byModel = await buildMixed({ model: "gemini-decision-2" });
    expect(byModel.verdicts.total).toBe(3);
    expect(byModel.verdicts.failed).toBe(0);

    const mismatch = await buildMixed({ provider: "opencode-go", model: "clef-2" });
    expect(mismatch.verdicts.total).toBe(0);
    expect(mismatch.verdicts.failureRate).toBeNull();
    expect(mismatch.verdicts.cacheHitRate).toBeNull();
    expect(mismatch.providers.byProvider).toEqual([]);
    expect(mismatch.providers.byProviderModel).toEqual([]);
    expect(mismatch.coverage.coverageRate).toBeNull();
  });

  it("SQL loaders apply the same filter to verdicts and reservations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-systemone-filter-"));
    const dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
    try {
      const base = {
        timestamp: FIXED_NOW - 60_000,
        cycleId: "cycle-filter",
        poolAddress: "PoolFilter1111111111111111111111111111111111",
        positionId: null,
        contractVersion: "2026-12-20.v3",
        statsSource: "datapi",
        feesMeasured: true,
        fromCache: false,
        cacheAgeMs: null,
        judgmentsJson: "{}",
        failure: null,
        estimatedCostUsd: 0.001,
        halveApplied: false,
        stressScore: null,
        threshold: null,
        providerAttempted: true,
        budgetReservedAtMs: FIXED_NOW - 61_000,
      };
      const effect = Effect.gen(function* () {
        const db = yield* DbService;
        const save = db.saveSystemOneVerdict;
        const reserve = db.saveSystemOneBudgetReservation;
        if (save === undefined || reserve === undefined) throw new Error("missing db methods");
        yield* save({
          ...base,
          provider: "cloudflare-workers-ai",
          model: "clef-2",
          requestId: "clef-req-1",
          failure: "rate_limited",
        });
        yield* save({
          ...base,
          provider: "opencode-go",
          model: "gemini-decision-2",
          requestId: "gem-req-1",
        });
        yield* reserve({
          requestId: "clef-req-1",
          reservedAtMs: FIXED_NOW - 62_000,
          estimatedCostUsd: 0.01,
          loggedAt: FIXED_NOW - 62_000,
        });
        yield* reserve({
          requestId: "gem-req-1",
          reservedAtMs: FIXED_NOW - 62_000,
          estimatedCostUsd: 0.02,
          loggedAt: FIXED_NOW - 62_000,
        });
        yield* reserve({
          requestId: "orphan-req",
          reservedAtMs: FIXED_NOW - 62_000,
          estimatedCostUsd: 0.03,
          loggedAt: FIXED_NOW - 62_000,
        });
      });
      await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));

      const allRows = readSystemOneReportRows(dbPath, 0);
      expect(allRows).toHaveLength(2);
      const geminiRows = readSystemOneReportRows(dbPath, 0, { provider: "opencode-go" });
      expect(geminiRows).toHaveLength(1);
      expect(geminiRows[0]?.provider).toBe("opencode-go");
      expect(geminiRows[0]?.model).toBe("gemini-decision-2");

      const allReservations = readSystemOneReportReservations(dbPath, 0);
      expect(allReservations.map((row) => row.requestId)).toEqual([
        "clef-req-1",
        "gem-req-1",
        "orphan-req",
      ]);
      const geminiReservations = readSystemOneReportReservations(dbPath, 0, {
        provider: "opencode-go",
      });
      expect(geminiReservations.map((row) => row.requestId)).toEqual(["gem-req-1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scopes daily stats to the configured provider/model (status surface)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-systemone-stats-filter-"));
    const dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
    try {
      const base = {
        timestamp: FIXED_NOW - 60_000,
        budgetReservedAtMs: FIXED_NOW - 61_000,
        cycleId: "cycle-stats-filter",
        poolAddress: "PoolStatsFilter1111111111111111111111111111",
        positionId: null,
        contractVersion: "2026-12-20.v3",
        statsSource: "datapi",
        feesMeasured: true,
        fromCache: false,
        cacheAgeMs: null,
        judgmentsJson: "{}",
        failure: null,
        halveApplied: false,
        stressScore: null,
        threshold: null,
        providerAttempted: true,
      };
      const effect = Effect.gen(function* () {
        const db = yield* DbService;
        const save = db.saveSystemOneVerdict;
        const reserve = db.saveSystemOneBudgetReservation;
        const stats = db.getSystemOneDailyStats;
        if (save === undefined || reserve === undefined || stats === undefined) {
          throw new Error("missing db methods");
        }
        yield* save({
          ...base,
          provider: "cloudflare-workers-ai",
          model: "clef-2",
          requestId: "clef-req-1",
          estimatedCostUsd: 0.1,
        });
        yield* save({
          ...base,
          provider: "opencode-go",
          model: "gemini-decision-2",
          requestId: "gem-req-1",
          estimatedCostUsd: 0.003,
        });
        yield* save({
          ...base,
          provider: "opencode-go",
          model: "gemini-decision-2",
          requestId: "gem-req-1",
          estimatedCostUsd: 0.004,
        });
        yield* reserve({
          requestId: "gem-req-1",
          reservedAtMs: FIXED_NOW - 62_000,
          estimatedCostUsd: 0.01,
          loggedAt: FIXED_NOW - 62_000,
        });
        return {
          all: yield* stats(0),
          gemini: yield* stats(0, { provider: "opencode-go", model: "gemini-decision-2" }),
        };
      });
      const result = await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));
      expect(result.all.calls).toBe(2);
      expect(result.all.estimatedSpendUsd).toBeCloseTo(0.11, 10);
      // Reservation-backed Gemini batch counts once at its full cost; the
      // Clef-2 verdict no longer inflates the active provider's status numbers.
      expect(result.gemini.calls).toBe(1);
      expect(result.gemini.estimatedSpendUsd).toBeCloseTo(0.01, 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps persisted breaker state provider/model-scoped (Clef-2 cooldown never poisons Gemini status)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-systemone-breaker-scope-"));
    const dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
    try {
      const clefConfig = {
        systemOneEnabled: true,
        systemOneProvider: "cloudflare-workers-ai",
        systemOneModel: "clef-2",
        cloudflareAccountId: "acct",
        cloudflareApiToken: "tok",
      } as const;
      const geminiConfig = {
        systemOneEnabled: true,
        systemOneProvider: "opencode-go",
        systemOneModel: "gemini-decision-2",
        opencodeApiKey: "key",
      } as const;
      const clefKey = systemOneBreakerStateKeyForConfig(clefConfig);
      const geminiKey = systemOneBreakerStateKeyForConfig(geminiConfig);
      expect(clefKey).not.toBe(geminiKey);
      const now = Date.now();
      const effect = Effect.gen(function* () {
        const db = yield* DbService;
        if (db.setMetadata === undefined || db.getMetadata === undefined) {
          throw new Error("missing metadata methods");
        }
        yield* db.setMetadata(
          clefKey,
          JSON.stringify({ cooldownUntil: now + 60_000, failures: 5 }),
        );
        return {
          clefRaw: yield* db.getMetadata(clefKey),
          geminiRaw: yield* db.getMetadata(geminiKey),
        };
      });
      const result = await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));
      expect(persistedSystemOneBreakerOpen(result.clefRaw, now)).toBe(true);
      // No Gemini-scoped state was ever written: unknown (null), never inherited-open.
      expect(result.geminiRaw).toBeNull();
      expect(persistedSystemOneBreakerOpen(result.geminiRaw, now)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI human + JSON surfaces show configured/filtered provider attribution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-systemone-cli-filter-"));
    const dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
    try {
      const base = {
        timestamp: FIXED_NOW - 60_000,
        budgetReservedAtMs: FIXED_NOW - 61_000,
        cycleId: "cycle-cli-filter",
        poolAddress: "PoolCliFilter11111111111111111111111111111",
        positionId: null,
        contractVersion: "2026-12-20.v3",
        statsSource: "datapi",
        feesMeasured: true,
        fromCache: false,
        cacheAgeMs: null,
        judgmentsJson: "{}",
        estimatedCostUsd: 0.001,
        halveApplied: false,
        stressScore: null,
        threshold: null,
        providerAttempted: true,
      };
      const effect = Effect.gen(function* () {
        const db = yield* DbService;
        const save = db.saveSystemOneVerdict;
        if (save === undefined) throw new Error("missing db methods");
        yield* save({ ...base, provider: "cloudflare-workers-ai", model: "clef-2", failure: null });
        yield* save({
          ...base,
          provider: "cloudflare-workers-ai",
          model: "clef-2",
          failure: "rate_limited",
        });
        yield* save({
          ...base,
          provider: "opencode-go",
          model: "gemini-decision-2",
          failure: null,
        });
      });
      await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));

      const env = {
        ...isolatedEnv(join(dir, "home")),
        SYSTEMONE_PROVIDER: "opencode-go",
        SYSTEMONE_MODEL: "gemini-decision-2",
      };
      const human = runCli(env, ["systemone", "report", "--days", "30", "--db", dbPath]);
      expect(human.exitCode, human.stderr).toBe(0);
      expect(human.stdout).toContain("configured: provider=opencode-go model=gemini-decision-2");
      expect(human.stdout).toContain("by provider/model:");
      expect(human.stdout).toContain("cloudflare-workers-ai/clef-2: total 2 ok 1 failed 1");
      expect(human.stdout).toContain("opencode-go/gemini-decision-2: total 1 ok 1 failed 0");
      expect(human.stdout).toContain("failureRate 0.000");

      const filtered = runCli(env, [
        "systemone",
        "report",
        "--json",
        "--days",
        "30",
        "--db",
        dbPath,
        "--provider",
        "opencode-go",
      ]);
      expect(filtered.exitCode, filtered.stderr).toBe(0);
      // SAFETY: the CLI emits one JSON report envelope; this test reads its fields.
      const parsed = JSON.parse(filtered.stdout) as {
        readonly report: {
          readonly verdicts: { readonly total: number; readonly failed: number };
          readonly filter: { readonly provider: string | null; readonly model: string | null };
          readonly configured: { readonly provider: string | null; readonly model: string | null };
          readonly providers: { readonly byProviderModel: ReadonlyArray<unknown> };
        };
      };
      expect(parsed.report.verdicts.total).toBe(1);
      expect(parsed.report.verdicts.failed).toBe(0);
      expect(parsed.report.filter.provider).toBe("opencode-go");
      expect(parsed.report.configured.provider).toBe("opencode-go");
      expect(parsed.report.configured.model).toBe("gemini-decision-2");
      expect(parsed.report.providers.byProviderModel).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
