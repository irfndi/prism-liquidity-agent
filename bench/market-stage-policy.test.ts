/**
 * Market-stage Slice 2 (shadow telemetry) + Slice 3 (paper-first ENTER posture)
 * tests: pure policy/telemetry helpers, config clamps, cycle wiring, default
 * OFF byte-identical behavior, crash ENTER-only block, thin fee-floor + size
 * throttle with min-ticket respect, and status/report exposure.
 */
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import {
  ConfigLive,
  ConfigService,
  clearConfigWarnings,
  type AppConfig,
} from "../engine/config-service.js";
import { AuditService, DbService, type MeteoraDatapiApi } from "../engine/services.js";
import { readHarnessReadModel } from "../engine/harness-read-model.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import {
  DEFAULT_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
  DEFAULT_MARKET_STAGE_THIN_SIZE_MULT,
  applyMarketStageSizeMult,
  resolveMarketStagePosture,
} from "../engine/market-stage-policy.js";
import { resolveMarketStageEntryPolicyKernel as resolveMarketStageEntryPolicy } from "../engine/blood-market-stage-kernels.js";
import {
  MARKET_STAGE_AUDIT_POOL,
  MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY,
  MARKET_STAGE_HISTORY_METADATA_KEY,
  MARKET_STAGE_SOL_DAILY_METADATA_KEY,
  aggregateMeasuredFeeTvlRatio,
  appendMarketStageHistory,
  deriveCrashInputFromSolRing,
  formatMarketStageStatusLines,
  observeFeeAltitude,
  parseFeeAltitudeState,
  parseMarketStageHistory,
  parseSolDailyRing,
  readMarketStageStatus,
  serializeFeeAltitudeState,
  serializeMarketStageHistory,
  serializeSolDailyRing,
  solDailySeriesFromRing,
  upsertSolDailyClose,
  utcDayKey,
  type MarketStageHistoryEntry,
} from "../engine/market-stage-telemetry.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";
import type { PoolSnapshot } from "../engine/types.js";

const POOL = "MarketStagePool111111111111111111111111111111";

const STAGES = ["growth", "reversal", "crash", "thin", "unknown"] as const;

const SOL_CRASH_RING = [
  { day: "2026-12-18", close: 100 },
  { day: "2026-12-19", close: 100 },
  { day: "2026-12-20", close: 100 },
  { day: "2026-12-21", close: 100 },
  { day: "2026-12-22", close: 100 },
  { day: "2026-12-23", close: 100 },
  { day: "2026-12-24", close: 80 },
];

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

function strongPoolConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    watchlistPools: [POOL],
    paperPortfolioUsd: 10_000,
    scanIntervalMs: 100,
    taGateEnabled: false,
    ...overrides,
  };
}

function strongAdapter(overrides: Partial<ReturnType<typeof makePool>> = {}) {
  return makeAdapter({
    [POOL]: makePool({
      address: POOL,
      tvlUsd: 200_000,
      volume24hUsd: 200_000,
      fees24hUsd: 2_000,
      ...overrides,
    }),
  });
}

function strongDatapi(fees24hUsd = 2_000): MeteoraDatapiApi {
  return {
    getPoolData: (address: string) =>
      Effect.succeed(
        makeDatapiStats({
          address,
          tvlUsd: 200_000,
          volume24hUsd: 200_000,
          fees24hUsd,
        }),
      ),
  };
}

type HarnessModel = Effect.Success<ReturnType<typeof readHarnessReadModel>>;

async function runAndCollect(
  layer: ReturnType<typeof makeTestLayer>,
  seed?: (db: {
    setMetadata: (key: string, value: string) => Effect.Effect<void, Error>;
  }) => Effect.Effect<void, Error>,
  cycles = 1,
): Promise<{
  decisions: ReadonlyArray<DecisionRow>;
  positions: ReadonlyArray<{ depositedUsd: number }>;
  metadata: Readonly<Record<string, string | null>>;
  model: HarnessModel;
}> {
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (seed !== undefined) yield* seed(db);
    yield* runProgramCycle(program, { cycles, fallbackMs: 4_000 });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(300);
    const positions = yield* db.getAllPositions();
    const config = yield* ConfigService;
    const metadata = {
      history: yield* db
        .getMetadata(MARKET_STAGE_HISTORY_METADATA_KEY)
        .pipe(Effect.catch(() => Effect.succeed(null))),
      sol: yield* db
        .getMetadata(MARKET_STAGE_SOL_DAILY_METADATA_KEY)
        .pipe(Effect.catch(() => Effect.succeed(null))),
      fee: yield* db
        .getMetadata(MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY)
        .pipe(Effect.catch(() => Effect.succeed(null))),
    };
    const model = yield* readHarnessReadModel({
      db,
      config,
      dbPath: ":memory:",
      decisionLimit: 50,
    });
    return { decisions, positions, metadata, model };
  });
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          decisions: ReadonlyArray<DecisionRow>;
          positions: ReadonlyArray<{ depositedUsd: number }>;
          metadata: Readonly<Record<string, string | null>>;
          model: HarnessModel;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  clearConfigWarnings();
});

// ─── Pure policy ────────────────────────────────────────────────────────────

describe("market-stage entry policy (pure)", () => {
  it("defaults OFF and unknown/growth/reversal are no-ops", async () => {
    for (const stage of STAGES) {
      expect(await resolveMarketStageEntryPolicy({ enabled: false, stage })).toEqual({
        action: "none",
        blockEnter: false,
        feeFloorMult: 1,
        sizeMult: 1,
      });
    }
    for (const stage of ["unknown", "growth", "reversal"] as const) {
      expect(await resolveMarketStageEntryPolicy({ enabled: true, stage })).toEqual({
        action: "none",
        blockEnter: false,
        feeFloorMult: 1,
        sizeMult: 1,
      });
    }
  });

  it("crash blocks ENTER only and thin throttles with clamped multipliers", async () => {
    expect(await resolveMarketStageEntryPolicy({ enabled: true, stage: "crash" })).toEqual({
      action: "block",
      blockEnter: true,
      feeFloorMult: 1,
      sizeMult: 1,
    });
    expect(
      await resolveMarketStageEntryPolicy({
        enabled: true,
        stage: "thin",
        feeFloorMult: 2,
        sizeMult: 0.5,
      }),
    ).toEqual({ action: "throttle", blockEnter: false, feeFloorMult: 2, sizeMult: 0.5 });
    expect(
      await resolveMarketStageEntryPolicy({
        enabled: true,
        stage: "thin",
        feeFloorMult: 99,
        sizeMult: 0.001,
      }),
    ).toEqual({ action: "throttle", blockEnter: false, feeFloorMult: 10, sizeMult: 0.05 });
    expect(
      await resolveMarketStageEntryPolicy({
        enabled: true,
        stage: "thin",
        feeFloorMult: 0.1,
        sizeMult: 5,
      }),
    ).toEqual({ action: "throttle", blockEnter: false, feeFloorMult: 1, sizeMult: 1 });
  });

  it("resolves defaults and size scaling never increases", async () => {
    expect(
      await resolveMarketStageEntryPolicy({
        enabled: false,
        stage: "crash",
        feeFloorMult: undefined,
        sizeMult: undefined,
      }),
    ).toEqual({
      action: "none",
      blockEnter: false,
      feeFloorMult: 1,
      sizeMult: 1,
    });
    expect(
      await resolveMarketStageEntryPolicy({
        enabled: true,
        stage: "thin",
        feeFloorMult: DEFAULT_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
        sizeMult: DEFAULT_MARKET_STAGE_THIN_SIZE_MULT,
      }),
    ).toMatchObject({ action: "throttle", feeFloorMult: 2, sizeMult: 0.5 });
    expect(applyMarketStageSizeMult(500, 0.5)).toBe(250);
    expect(applyMarketStageSizeMult(500, 1)).toBe(500);
    expect(applyMarketStageSizeMult(500, 2)).toBe(500);
    expect(applyMarketStageSizeMult(0, 0.5)).toBe(0);
  });

  it("holds fail-open/block/throttle invariants over arbitrary configs", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.constantFrom(...STAGES),
        fc.double({ min: -10, max: 100, noNaN: true }),
        fc.double({ min: -10, max: 100, noNaN: true }),
        async (enabled, stage, feeFloorMult, sizeMult) => {
          const decision = await resolveMarketStageEntryPolicy({
            enabled,
            stage,
            feeFloorMult,
            sizeMult,
          });
          if (!enabled || stage === "unknown" || stage === "growth" || stage === "reversal") {
            expect(decision).toEqual({
              action: "none",
              blockEnter: false,
              feeFloorMult: 1,
              sizeMult: 1,
            });
          }
          expect(decision.blockEnter).toBe(enabled && stage === "crash");
          expect(decision.feeFloorMult).toBeGreaterThanOrEqual(1);
          expect(decision.feeFloorMult).toBeLessThanOrEqual(10);
          expect(decision.sizeMult).toBeGreaterThanOrEqual(0.05);
          expect(decision.sizeMult).toBeLessThanOrEqual(1);
        },
      ),
      { numRuns: 150 },
    );
  });
});

// ─── Config loader ──────────────────────────────────────────────────────────

describe("market-stage config knobs", () => {
  it("default OFF (2x floor, 0.5x size) and clamps overrides", async () => {
    vi.stubEnv("MARKET_STAGE_POLICY_ENABLED", undefined);
    vi.stubEnv("MARKET_STAGE_THIN_FEE_FLOOR_MULT", undefined);
    vi.stubEnv("MARKET_STAGE_THIN_SIZE_MULT", undefined);
    const defaults = await loadConfig();
    expect(defaults.marketStagePolicyEnabled).toBe(false);
    expect(defaults.marketStageThinFeeFloorMult).toBe(2);
    expect(defaults.marketStageThinSizeMult).toBe(0.5);

    vi.stubEnv("MARKET_STAGE_POLICY_ENABLED", "true");
    vi.stubEnv("MARKET_STAGE_THIN_FEE_FLOOR_MULT", "3");
    vi.stubEnv("MARKET_STAGE_THIN_SIZE_MULT", "0.25");
    const tuned = await loadConfig();
    expect(tuned.marketStagePolicyEnabled).toBe(true);
    expect(tuned.marketStageThinFeeFloorMult).toBe(3);
    expect(tuned.marketStageThinSizeMult).toBe(0.25);

    vi.stubEnv("MARKET_STAGE_THIN_FEE_FLOOR_MULT", "99");
    vi.stubEnv("MARKET_STAGE_THIN_SIZE_MULT", "5");
    const clampedHigh = await loadConfig();
    expect(clampedHigh.marketStageThinFeeFloorMult).toBe(10);
    expect(clampedHigh.marketStageThinSizeMult).toBe(1);

    vi.stubEnv("MARKET_STAGE_THIN_FEE_FLOOR_MULT", "0.1");
    vi.stubEnv("MARKET_STAGE_THIN_SIZE_MULT", "0");
    const clampedLow = await loadConfig();
    expect(clampedLow.marketStageThinFeeFloorMult).toBe(1);
    expect(clampedLow.marketStageThinSizeMult).toBe(0.05);
  });
});

// ─── Pure telemetry helpers ─────────────────────────────────────────────────

describe("market-stage telemetry helpers", () => {
  it("round-trips bounded history rings and projects the status view", () => {
    const entry = (
      at: number,
      stage: MarketStageHistoryEntry["stage"],
    ): MarketStageHistoryEntry => ({
      at,
      cycleId: `c${at}`,
      stage,
      known: { solTrend: true, feeAltitude: true, herding: true, crash: false },
      reasons: [`stage=${stage}`, "solTrend: x", "feeAltitude: x", "herding: x", "crash: x"],
    });
    let history: MarketStageHistoryEntry[] = [];
    for (let i = 0; i < 60; i += 1) history = appendMarketStageHistory(history, entry(i, "thin"));
    expect(history).toHaveLength(48);
    expect(history[0]?.at).toBe(59);
    const parsed = parseMarketStageHistory(serializeMarketStageHistory(history));
    expect(parsed).toHaveLength(48);
    const status = readMarketStageStatus(serializeMarketStageHistory(history));
    expect(status).toMatchObject({ stage: "thin", updatedAt: 59, cycleId: "c59" });
    expect(status?.history).toHaveLength(12);
    expect(readMarketStageStatus(null)).toBeNull();
    expect(parseMarketStageHistory("{bad json")).toEqual([]);
    expect(parseMarketStageHistory(JSON.stringify([{ at: "x" }]))).toEqual([]);
    const lines = formatMarketStageStatusLines(status);
    expect(lines[0]).toContain("Market stage: thin");
    expect(lines[1]).toContain("reasons:");
    expect(lines[2]).toContain("recent:");
    expect(formatMarketStageStatusLines(null)).toEqual([]);
  });

  it("maintains the bounded SOL daily ring, series and crash drawdown", () => {
    let ring = parseSolDailyRing(null);
    for (let day = 1; day <= 20; day += 1) {
      const key = `2026-12-${String(day).padStart(2, "0")}`;
      ring = upsertSolDailyClose(ring, key, 100 + day);
    }
    expect(ring).toHaveLength(14);
    expect(ring[0]?.day).toBe("2026-12-07");
    expect(ring[13]?.day).toBe("2026-12-20");
    const updated = upsertSolDailyClose(ring, "2026-12-20", 80);
    expect(updated[13]).toEqual({ day: "2026-12-20", close: 80 });
    expect(parseSolDailyRing(serializeSolDailyRing(updated))).toEqual(updated);
    expect(solDailySeriesFromRing(updated)).toHaveLength(14);
    const crash = deriveCrashInputFromSolRing(SOL_CRASH_RING);
    expect(crash?.multiDayDrawdownPct).toBeCloseTo(20, 6);
    expect(deriveCrashInputFromSolRing([{ day: "2026-12-24", close: 100 }])).toBeNull();
    expect(parseSolDailyRing("not-json")).toEqual([]);
    expect(utcDayKey(Date.UTC(2026, 11, 25, 12))).toBe("2026-12-25");
  });

  it("computes measured-only aggregate fee/TVL and sustained-low thin evidence", () => {
    expect(
      aggregateMeasuredFeeTvlRatio([
        { measured: true, feeAprPct: 365, tvlUsd: 100 },
        { measured: false, feeAprPct: 3650, tvlUsd: 100 },
        { measured: true, feeAprPct: 730, tvlUsd: 300 },
      ]),
    ).toBeCloseTo((365 * 100 + 730 * 300) / (36_500 * 400), 12);
    expect(
      aggregateMeasuredFeeTvlRatio([{ measured: false, feeAprPct: 100, tvlUsd: 100 }]),
    ).toBeNull();

    const baselineState = {
      daily: [{ day: "2026-12-23", ratio: 0.02 }],
      recent: [{ at: Date.UTC(2026, 11, 23, 23, 30), ratio: 0.01 }],
    };
    const day1Ms = Date.UTC(2026, 11, 24, 0, 0);
    const firstLow = observeFeeAltitude(
      { daily: [{ day: "2026-12-23", ratio: 0.02 }], recent: [] },
      0.01,
      day1Ms,
    );
    expect(firstLow.input).toMatchObject({
      measured: true,
      currentFeeTvlRatio: 0.01,
      baselineFeeTvlRatio: 0.02,
      sustainedLowObservations: 1,
    });
    const secondLow = observeFeeAltitude(baselineState, 0.01, day1Ms + 60_000);
    expect(secondLow.input).toMatchObject({ sustainedLowObservations: 2 });
    // The daily ring stores the day's high-water ratio so an intraday low
    // streak cannot collapse the baseline.
    const nextDay = observeFeeAltitude(secondLow.state, 0.01, day1Ms + 86_400_000);
    expect(nextDay.input).toMatchObject({ baselineFeeTvlRatio: 0.02 });
    expect(nextDay.state.daily.find((p) => p.day === "2026-12-24")?.ratio).toBe(0.01);
    expect(nextDay.state.daily.find((p) => p.day === "2026-12-25")?.ratio).toBe(0.01);
    const recovered = observeFeeAltitude(baselineState, 0.02, day1Ms + 120_000);
    expect(recovered.input).toMatchObject({ sustainedLowObservations: 0 });
    // No baseline yet → input is measured but lacks baseline (classifier unknown).
    const cold = observeFeeAltitude({ daily: [], recent: [] }, 0.01, day1Ms + 180_000);
    expect(cold.input).toEqual({ measured: true, currentFeeTvlRatio: 0.01 });
    const unknown = observeFeeAltitude(baselineState, null, day1Ms + 240_000);
    expect(unknown.input).toBeNull();
    expect(parseFeeAltitudeState("bad")).toEqual({ daily: [], recent: [] });
    expect(parseFeeAltitudeState(serializeFeeAltitudeState(secondLow.state))).toEqual(
      secondLow.state,
    );
  });
});

// ─── Cycle wiring + policy integration ──────────────────────────────────────

describe("market-stage telemetry + policy E2E (paper)", () => {
  it("persists shadow telemetry, audits the stage and exposes it in status/report model", async () => {
    const layer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(),
      configOverrides: strongPoolConfig(),
    });
    const { decisions, metadata, model } = await runAndCollect(layer, (db) =>
      db.setMetadata(MARKET_STAGE_SOL_DAILY_METADATA_KEY, serializeSolDailyRing(SOL_CRASH_RING)),
    );
    const sentinel = decisions.filter(
      (d) => d.poolAddress === MARKET_STAGE_AUDIT_POOL && d.reasoning.includes("[market-stage]"),
    );
    expect(sentinel).toHaveLength(1);
    expect(sentinel[0]?.reasoning).toContain("stage=crash");
    expect(sentinel[0]?.reasoning).toContain("known.crash=true");
    expect(sentinel[0]?.reasoning).toContain("policy=off");
    expect(metadata.history).toContain("crash");
    expect(model.marketStage).toMatchObject({
      stage: "crash",
      known: { solTrend: true, feeAltitude: false, herding: false, crash: true },
    });
    expect(model.marketStage?.reasons).toHaveLength(5);
    expect(model.marketStage?.history).toHaveLength(1);
    expect(formatMarketStageStatusLines(model.marketStage).length).toBeGreaterThan(0);
  }, 20_000);

  it("exposes marketStage additively in prism report analytics", async () => {
    const layer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(),
      configOverrides: strongPoolConfig(),
    });
    const history: MarketStageHistoryEntry[] = [
      {
        at: Date.now(),
        cycleId: "cycle-report",
        stage: "thin",
        known: { solTrend: true, feeAltitude: true, herding: true, crash: false },
        reasons: [
          "stage=thin: sustained low measured fee altitude",
          "solTrend: flat (3d/7d MA spread 0.00%)",
          "feeAltitude: ratio=0.50x baseline; thin confirmed",
          "herding: calm (edgeDensity=0.10 meanCorrelation=0.10)",
          "crash: unknown",
        ],
      },
    ];
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.setMetadata(
        MARKET_STAGE_HISTORY_METADATA_KEY,
        serializeMarketStageHistory(history),
      );
      return yield* buildReportAnalytics({ db, walletAddress: null });
    });
    const report = await Effect.runPromise(
      asOwner<Effect.Effect<Effect.Success<ReturnType<typeof buildReportAnalytics>>, Error, never>>(
        Effect.provide(test, layer),
      ),
    );
    expect(report.marketStage?.stage).toBe("thin");
    expect(report.marketStage?.known.crash).toBe(false);
    expect(report.marketStage?.reasons).toHaveLength(5);
    expect(report.marketStage?.history).toHaveLength(1);
  }, 20_000);

  it("default OFF is byte-identical: a crash stage does not change ENTER execution", async () => {
    const controlLayer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(),
      configOverrides: strongPoolConfig(),
    });
    const control = await runAndCollect(controlLayer);
    const controlEnter = control.decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(controlEnter, "control pool must enter").toBeDefined();

    const crashLayer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(),
      configOverrides: strongPoolConfig({ marketStagePolicyEnabled: false }),
    });
    const crash = await runAndCollect(crashLayer, (db) =>
      db.setMetadata(MARKET_STAGE_SOL_DAILY_METADATA_KEY, serializeSolDailyRing(SOL_CRASH_RING)),
    );
    expect(crash.model.marketStage?.stage).toBe("crash");
    const crashEnter = crash.decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(crashEnter, "disabled policy must not block ENTER on crash").toBeDefined();
    expect(crash.positions[0]?.depositedUsd).toBe(control.positions[0]?.depositedUsd);
    expect(
      crash.decisions.some(
        (d) =>
          d.poolAddress === POOL &&
          (d.reasoning.includes("[market-stage]") ||
            d.reasoning.includes("[market-stage-throttle]")),
      ),
    ).toBe(false);
  }, 25_000);

  it("unknown stage fails open even with the policy enabled", async () => {
    const layer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(),
      configOverrides: strongPoolConfig({ marketStagePolicyEnabled: true }),
    });
    const result = await runAndCollect(layer);
    expect(result.model.marketStage?.stage).toBe("unknown");
    const enter = result.decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(enter, "unknown stage must not block ENTER").toBeDefined();
    expect(
      result.decisions.some(
        (d) =>
          d.poolAddress === POOL &&
          (d.reasoning.includes("[market-stage]") ||
            d.reasoning.includes("[market-stage-throttle]")),
      ),
    ).toBe(false);
  }, 20_000);

  it("crash blocks new ENTERs with a [market-stage] row", async () => {
    const layer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(),
      configOverrides: strongPoolConfig({ marketStagePolicyEnabled: true }),
    });
    const { decisions, positions } = await runAndCollect(layer, (db) =>
      db.setMetadata(MARKET_STAGE_SOL_DAILY_METADATA_KEY, serializeSolDailyRing(SOL_CRASH_RING)),
    );
    expect(positions).toHaveLength(0);
    expect(
      decisions.some((d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed),
    ).toBe(false);
    const row = decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "ENTER" &&
        d.reasoning.includes("[market-stage] stage=crash"),
    );
    expect(row).toBeDefined();
    expect(row?.riskResult.approved).toBe(false);
    expect(row?.reasoning).toContain("MARKET_STAGE_POLICY_ENABLED=true");
    expect(row?.reasoning).toContain("EXIT/REBALANCE unaffected");
  }, 20_000);

  it("crash never blocks EXIT (tvl-drop control)", async () => {
    const snapshot: PoolSnapshot = {
      poolAddress: POOL,
      timestamp: Date.now() - 600_000,
      activeBinId: 5000,
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      currentPrice: 150,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      statsSource: "datapi",
      binArray: {
        lowerBinId: 4980,
        upperBinId: 5020,
        bins: [],
        activeBinId: 5000,
      },
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: makePool({ address: POOL, tvlUsd: 60_000, fees24hUsd: 300 }),
      }),
      datapi: {
        getPoolData: (address: string) =>
          Effect.succeed(makeDatapiStats({ address, tvlUsd: 60_000, fees24hUsd: 300 })),
      },
      configOverrides: strongPoolConfig({
        marketStagePolicyEnabled: true,
        tvlDropExitPct: 0.3,
      }),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.saveSnapshot(snapshot);
      yield* db.setMetadata(
        MARKET_STAGE_SOL_DAILY_METADATA_KEY,
        serializeSolDailyRing(SOL_CRASH_RING),
      );
      yield* db.savePosition(makePosition({ poolAddress: POOL }));
      yield* runProgramCycle(program, { cycles: 1, fallbackMs: 4_000 });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(200);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );
    expect(decisions.some((d) => d.poolAddress === POOL && d.action === "EXIT" && d.executed)).toBe(
      true,
    );
    expect(
      decisions.some((d) => d.poolAddress === POOL && d.reasoning.includes("[market-stage]")),
    ).toBe(false);
  }, 20_000);

  it("thin stage cuts ENTER size respecting max/min tickets and tags the audit row", async () => {
    const layer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(2_000),
      configOverrides: strongPoolConfig({
        marketStagePolicyEnabled: true,
        marketStageThinFeeFloorMult: 2,
        marketStageThinSizeMult: 0.5,
        maxPositionsPerPool: 2,
      }),
    });
    const feeState = serializeFeeAltitudeState({
      daily: [{ day: "2026-12-24", ratio: 0.04 }],
      recent: [{ at: 1, ratio: 0.01 }],
    });
    const result = await runAndCollect(
      layer,
      (db) => db.setMetadata(MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY, feeState),
      2,
    );
    expect(result.model.marketStage?.stage).toBe("thin");
    expect(result.positions).toHaveLength(2);
    const sizes = result.positions.map((p) => p.depositedUsd).sort((a, b) => b - a);
    expect(sizes[0]).toBeCloseTo(500, 2);
    expect(sizes[1]).toBeCloseTo(250, 2);
    const throttleRow = result.decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "ENTER" &&
        d.reasoning.includes("[market-stage-throttle] stage=thin size×0.5"),
    );
    expect(throttleRow).toBeDefined();
    expect(throttleRow?.executed).toBe(true);
  }, 25_000);

  it("thin stage skips an ENTER whose throttled size falls below the min ticket", async () => {
    const layer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(2_000),
      configOverrides: strongPoolConfig({
        marketStagePolicyEnabled: true,
        marketStageThinSizeMult: 0.5,
        maxPositionsPerPool: 2,
        minEntrySizeUsd: 300,
      }),
    });
    const feeState = serializeFeeAltitudeState({
      daily: [{ day: "2026-12-24", ratio: 0.04 }],
      recent: [{ at: 1, ratio: 0.01 }],
    });
    const result = await runAndCollect(
      layer,
      (db) => db.setMetadata(MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY, feeState),
      2,
    );
    expect(result.model.marketStage?.stage).toBe("thin");
    expect(result.positions).toHaveLength(1);
    const skipRow = result.decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "ENTER" &&
        d.reasoning.includes("[market-stage-throttle] stage=thin") &&
        d.reasoning.includes("below minimum ticket"),
    );
    expect(skipRow).toBeDefined();
    expect(skipRow?.riskResult.approved).toBe(false);
  }, 25_000);

  it("thin stage raises the measured market fee-APR floor and rejects below it", async () => {
    // fee APR = 822 * 365 * 100 / 200_000 ≈ 150%: passes the base 100% floor,
    // fails the thin 2x floor (200%).
    const layer = makeTestLayer({
      adapter: strongAdapter({ fees24hUsd: 822 }),
      datapi: strongDatapi(822),
      configOverrides: strongPoolConfig({
        marketStagePolicyEnabled: true,
        marketStageThinFeeFloorMult: 2,
        marketStageThinSizeMult: 0.5,
        marketScanMinFeeApr: 100,
        maxPositionsPerPool: 2,
        ilProtectionEnabled: false,
        runnerSwapCostPct: 0,
        feeCaptureConversionCostPct: 0,
        feeCaptureHarvestCostUsd: 0,
        harvestTxCostUsdEst: 0,
      }),
    });
    const feeState = serializeFeeAltitudeState({
      daily: [{ day: "2026-12-24", ratio: 0.02 }],
      recent: [{ at: 1, ratio: 0.0041 }],
    });
    const result = await runAndCollect(
      layer,
      (db) => db.setMetadata(MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY, feeState),
      2,
    );
    expect(result.model.marketStage?.stage).toBe("thin");
    expect(result.positions).toHaveLength(1);
    const floorRow = result.decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "ENTER" &&
        d.reasoning.includes("[market-stage-throttle] stage=thin") &&
        d.reasoning.includes("fee-floor=200.0%"),
    );
    expect(floorRow).toBeDefined();
    expect(floorRow?.riskResult.approved).toBe(false);
  }, 25_000);
});

// ─── Paper-first posture A/B (MARKET_STAGE_POSTURE_ENABLED) ────────────────

const SOL_GROWTH_SERIES = [
  { day: "2026-12-18", close: 100 },
  { day: "2026-12-19", close: 100 },
  { day: "2026-12-20", close: 100 },
  { day: "2026-12-21", close: 100 },
  { day: "2026-12-22", close: 110 },
  { day: "2026-12-23", close: 120 },
  { day: "2026-12-24", close: 130 },
];

const HEALTHY_FEE_STATE = serializeFeeAltitudeState({
  daily: [{ day: "2026-12-24", ratio: 0.005 }],
  recent: [{ at: 1, ratio: 0.005 }],
});

function growthSeed(db: {
  setMetadata: (key: string, value: string) => Effect.Effect<void, Error>;
}): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    yield* db.setMetadata(
      MARKET_STAGE_SOL_DAILY_METADATA_KEY,
      serializeSolDailyRing(SOL_GROWTH_SERIES),
    );
    yield* db.setMetadata(MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY, HEALTHY_FEE_STATE);
  });
}

describe("market-stage posture (MARKET_STAGE_POSTURE_ENABLED)", () => {
  it("maps verdicts to explicit postures (default OFF neutral)", () => {
    for (const stage of STAGES) {
      expect(resolveMarketStagePosture({ enabled: false, stage }).posture).toBe("neutral");
    }
    const crash = resolveMarketStagePosture({ enabled: true, stage: "crash" });
    expect(crash).toMatchObject({
      posture: "enter-halt",
      blockEnter: true,
      feeFloorMult: 1,
      sizeMult: 1,
      winChurnEligible: false,
    });
    const thin = resolveMarketStagePosture({
      enabled: true,
      stage: "thin",
      thinFeeFloorMult: 2,
      thinSizeMult: 0.5,
    });
    expect(thin).toMatchObject({
      posture: "tighten",
      blockEnter: false,
      feeFloorMult: 2,
      sizeMult: 0.5,
      winChurnEligible: false,
    });
    const growth = resolveMarketStagePosture({ enabled: true, stage: "growth" });
    expect(growth).toMatchObject({
      posture: "full",
      blockEnter: false,
      feeFloorMult: 1,
      sizeMult: 1,
      winChurnEligible: true,
    });
    for (const stage of ["reversal", "unknown"] as const) {
      expect(resolveMarketStagePosture({ enabled: true, stage })).toMatchObject({
        posture: "neutral",
        blockEnter: false,
        feeFloorMult: 1,
        sizeMult: 1,
        winChurnEligible: false,
      });
    }
  });

  it("defaults OFF", async () => {
    vi.stubEnv("MARKET_STAGE_POSTURE_ENABLED", undefined);
    const config = await loadConfig();
    expect(config.marketStagePostureEnabled).toBe(false);
  });

  it("crash enter-halts new ENTERs and logs the posture in cycle + ENTER rows", async () => {
    const layer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(),
      configOverrides: strongPoolConfig({ marketStagePostureEnabled: true }),
    });
    const { decisions, positions } = await runAndCollect(layer, (db) =>
      db.setMetadata(MARKET_STAGE_SOL_DAILY_METADATA_KEY, serializeSolDailyRing(SOL_CRASH_RING)),
    );
    expect(positions).toHaveLength(0);
    const cycleRow = decisions.find(
      (d) =>
        d.poolAddress === MARKET_STAGE_AUDIT_POOL &&
        d.reasoning.includes("[market-stage]") &&
        d.reasoning.includes("posture=enter-halt"),
    );
    expect(cycleRow).toBeDefined();
    const enterRow = decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "ENTER" &&
        d.reasoning.includes("[market-stage] stage=crash") &&
        d.reasoning.includes("MARKET_STAGE_POSTURE_ENABLED=true") &&
        d.reasoning.includes("posture=enter-halt"),
    );
    expect(enterRow).toBeDefined();
    expect(enterRow?.riskResult.approved).toBe(false);
  }, 20_000);

  it("thin tightens the measured fee floor and halves the ticket", async () => {
    const layer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(2_000),
      configOverrides: strongPoolConfig({
        marketStagePostureEnabled: true,
        marketStageThinFeeFloorMult: 2,
        marketStageThinSizeMult: 0.5,
        maxPositionsPerPool: 2,
      }),
    });
    const feeState = serializeFeeAltitudeState({
      daily: [{ day: "2026-12-24", ratio: 0.04 }],
      recent: [{ at: 1, ratio: 0.01 }],
    });
    const result = await runAndCollect(
      layer,
      (db) => db.setMetadata(MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY, feeState),
      2,
    );
    expect(result.model.marketStage?.stage).toBe("thin");
    expect(result.positions).toHaveLength(2);
    const sizes = result.positions.map((p) => p.depositedUsd).sort((a, b) => b - a);
    expect(sizes[0]).toBeCloseTo(500, 2);
    expect(sizes[1]).toBeCloseTo(250, 2);
    const throttleRow = result.decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "ENTER" &&
        d.reasoning.includes("[market-stage-throttle] stage=thin") &&
        d.reasoning.includes("size×0.5") &&
        d.reasoning.includes("[market-stage-posture] stage=thin posture=tighten"),
    );
    expect(throttleRow).toBeDefined();
    expect(throttleRow?.executed).toBe(true);
  }, 25_000);

  it("growth keeps full configured sizing and logs the posture on cycle + ENTER rows", async () => {
    const controlLayer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(),
      configOverrides: strongPoolConfig({ maxPositionsPerPool: 2, maxOpenPositions: 2 }),
    });
    const control = await runAndCollect(controlLayer, growthSeed, 2);
    expect(control.model.marketStage?.stage).toBe("growth");

    const layer = makeTestLayer({
      adapter: strongAdapter(),
      datapi: strongDatapi(),
      configOverrides: strongPoolConfig({
        marketStagePostureEnabled: true,
        maxPositionsPerPool: 2,
        maxOpenPositions: 2,
      }),
    });
    const result = await runAndCollect(layer, growthSeed, 2);
    expect(result.model.marketStage?.stage).toBe("growth");
    expect(result.positions.length).toBe(control.positions.length);
    expect(result.positions.length).toBeGreaterThanOrEqual(2);
    const resultSizes = result.positions.map((p) => p.depositedUsd).sort((a, b) => a - b);
    const controlSizes = control.positions.map((p) => p.depositedUsd).sort((a, b) => a - b);
    expect(resultSizes).toEqual(controlSizes);
    const cycleRow = result.decisions.find(
      (d) =>
        d.poolAddress === MARKET_STAGE_AUDIT_POOL &&
        d.reasoning.includes("posture=full") &&
        d.reasoning.includes("win-churn=eligible"),
    );
    expect(cycleRow).toBeDefined();
    const enterRow = result.decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "ENTER" &&
        d.executed === true &&
        d.reasoning.includes("[market-stage-posture] stage=growth posture=full") &&
        d.reasoning.includes("win-churn=eligible"),
    );
    expect(enterRow).toBeDefined();
  }, 25_000);

  it("allows the win-aware churn ceiling only in growth posture", async () => {
    async function runChurn(withGrowthSeed: boolean): Promise<number> {
      const layer = makeTestLayer({
        adapter: strongAdapter(),
        datapi: strongDatapi(),
        configOverrides: strongPoolConfig({
          marketStagePostureEnabled: true,
          churnMaxEntriesPerPoolPerDay: 1,
          churnWinMaxEntriesPerPoolPerDay: 3,
          maxPositionsPerPool: 2,
          maxOpenPositions: 2,
        }),
      });
      const test = Effect.gen(function* () {
        const db = yield* DbService;
        const now = Date.now();
        const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
        yield* db.savePosition(
          makePosition({
            poolAddress: POOL,
            positionId: "prior-win",
            timestamp: dayStart - 3_600_000,
            closedAt: dayStart - 600_000,
            realizedPnlUsd: 12,
          }),
        );
        if (withGrowthSeed) yield* growthSeed(db);
        yield* runProgramCycle(program, { cycles: 2, fallbackMs: 4_000 });
        const all = yield* db.getAllPositions();
        return all.filter((p) => p.closedAt === null).length;
      });
      return Effect.runPromise(
        asOwner<Effect.Effect<number, Error, never>>(Effect.provide(test, layer)),
      );
    }
    expect(await runChurn(true)).toBe(2);
    expect(await runChurn(false)).toBe(1);
  }, 30_000);
});
