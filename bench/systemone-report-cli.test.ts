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
  buildSystemOneReport,
  buildSystemOneStatusSummary,
  readSystemOneReportRows,
} from "../engine/systemone-report.js";
import {
  resetSystemOneBudgetForTest,
  resetSystemOneGateForTest,
  resetSystemOneVerdictCacheForTest,
  systemOneCacheKey,
  systemOneCachedVerdictWithAge,
  systemOneStoreVerdict,
} from "../engine/systemone-gate.js";
import { resolveNormalEnterSize } from "../engine/program.js";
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
    const report = buildSystemOneReport(rows, {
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
