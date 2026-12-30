// oxlint-disable anti-slop/no-shape-in-symbol-names -- contract fixes deposit_shape_clear.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { deriveObservedEventLabels } from "../engine/systemone-calibration.js";
import {
  readClosedPositionsInWindow,
  readSystemOneReportRows,
  type SystemOneReportVerdictRow,
} from "../engine/systemone-report.js";
import { buildSystemOneReportKernel } from "../engine/systemone-report-kernel.js";
import {
  createSystemOneAdvisoryHost,
  seedSystemOneCachedConsult,
} from "../engine/cycle/systemone-plugin.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import type { SystemOneJudgments } from "../engine/systemone-contract.js";
import { makePosition } from "./helpers.js";

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const POOL = "PoolCalib1111111111111111111111111111111111111";

function snap(
  timestamp: number,
  tvlUsd: number,
  volume24hUsd: number,
  fees24hUsd: number,
  statsSource: string | null = "datapi",
) {
  return { timestamp, tvlUsd, volume24hUsd, fees24hUsd, statsSource };
}

describe("deriveObservedEventLabels", () => {
  const t0 = 1_000_000;
  const t1 = t0 + 600_000;
  const t2 = t0 + 1_200_000;

  it("labels drain + wash + spike from a collapsing snapshot window", () => {
    const labels = deriveObservedEventLabels({
      openedAt: t0,
      closedAt: t2,
      snapshots: [
        snap(t0, 100_000, 10_000, 100),
        snap(t1, 100_000, 600_000, 2_000),
        snap(t2, 40_000, 1_000, 10),
      ],
    });
    expect(labels).toEqual({ drainRisk: true, washManipulation: true, spikeExhaustion: true });
  });

  it("labels clear absences false on a stable measured window", () => {
    const labels = deriveObservedEventLabels({
      openedAt: t0,
      closedAt: t2,
      snapshots: [
        snap(t0, 100_000, 10_000, 100),
        snap(t1, 110_000, 11_000, 110),
        snap(t2, 105_000, 10_500, 105),
      ],
    });
    expect(labels).toEqual({ drainRisk: false, washManipulation: false, spikeExhaustion: false });
  });

  it("keeps wash/spike unknown on modeled sources but still reads drain from TVL", () => {
    const labels = deriveObservedEventLabels({
      openedAt: t0,
      closedAt: t2,
      snapshots: [
        snap(t0, 100_000, 900_000, 5_000, "heuristic"),
        snap(t2, 30_000, 900_000, 5_000, "heuristic"),
      ],
    });
    expect(labels.drainRisk).toBe(true);
    expect(labels.washManipulation).toBeNull();
    expect(labels.spikeExhaustion).toBeNull();
  });

  it("stays unknown with fewer than two in-window snapshots", () => {
    const labels = deriveObservedEventLabels({
      openedAt: t0,
      closedAt: t2,
      snapshots: [snap(t0, 100_000, 10_000, 100)],
    });
    expect(labels).toEqual({ drainRisk: null, washManipulation: null, spikeExhaustion: null });
  });
});

interface SampleSpec {
  readonly stress: number;
  readonly pnl: number;
  readonly pattern: number;
  readonly model?: string;
  readonly flipPredictions?: boolean;
}

const PATTERNS: ReadonlyArray<{
  readonly drain: boolean;
  readonly wash: boolean;
  readonly spike: boolean;
}> = [
  { drain: true, wash: true, spike: false },
  { drain: false, wash: true, spike: true },
  { drain: true, wash: false, spike: true },
  { drain: false, wash: false, spike: false },
];

function makeRow(index: number, spec: SampleSpec): SystemOneReportVerdictRow {
  const pattern = PATTERNS[spec.pattern % PATTERNS.length]!;
  const predict = (outcome: boolean): number => {
    const value = outcome ? 0.9 : 0.1;
    return spec.flipPredictions === true ? (outcome ? 0.1 : 0.9) : value;
  };
  const regimeOutcome = pattern.drain || pattern.wash || pattern.spike;
  return {
    id: index + 1,
    timestamp: NOW - 5_000,
    poolAddress: `PoolSample${index}1111111111111111111111111111`,
    positionId: `pos-${index}`,
    provider: "cloudflare-workers-ai",
    model: spec.model ?? "clef-2",
    contractVersion: "2026-12-20.v3",
    fromCache: false,
    failure: null,
    estimatedCostUsd: 0.001,
    judgmentsJson: JSON.stringify({
      drainRiskNoul: predict(pattern.drain),
      washManipulationNoul: predict(pattern.wash),
      spikeExhaustionNoul: predict(pattern.spike),
      regimeStressNoul: predict(regimeOutcome),
    }),
    stressScore: spec.stress,
    threshold: 0.35,
    halveApplied: false,
    position: {
      realizedPnlUsd: spec.pnl,
      realizedPnlSol: null,
      openedAt: NOW - 3_600_000,
      closedAt: NOW - 60_000,
      exitReason: null,
      positionMode: null,
      depositedUsd: 100,
    },
    observedEvents: {
      drainRisk: pattern.drain,
      washManipulation: pattern.wash,
      spikeExhaustion: pattern.spike,
    },
    observedLabelsAtMs: NOW - 60_000,
  };
}

/** 10 high (+$2) + 10 low (-$1) samples; calibration predictions track outcomes. */
function happyRows(overrides: Partial<SampleSpec> = {}): SystemOneReportVerdictRow[] {
  const specs: SampleSpec[] = [];
  for (let i = 0; i < 10; i++) {
    specs.push({ stress: 0.9, pnl: 2, pattern: i, ...overrides });
    specs.push({ stress: 0.1, pnl: -1, pattern: i + 2, ...overrides });
  }
  return specs.map((spec, i) => makeRow(i, spec));
}

async function happyReport(rows: SystemOneReportVerdictRow[]) {
  return buildSystemOneReportKernel(rows, {
    days: 30,
    minSamples: 20,
    threshold: 0.35,
    dailyBudgetUsd: 5,
    nowMs: NOW,
    closedPositionsInWindow: 20,
  });
}

describe("buildSystemOneReport promotion gate", () => {
  it("promotes only when every check holds (balanced cohorts, beating Brier)", async () => {
    const report = await happyReport(happyRows());
    expect(report.promotionChecks).toEqual({
      minSamplesMet: true,
      bothCohortsPresent: true,
      positiveHighNetPnl: true,
      expectancyLift: true,
      perCohortMinSamples: true,
      avgPnlLift: true,
      winRateNonNegative: true,
      profitFactorLift: true,
      positiveHighAvgPnl: true,
      calibrationAvailable: true,
      brierBeatsBaseRate: true,
      singleProviderModel: true,
    });
    expect(report.readyForPromotion).toBe(true);
    for (const key of [
      "drain_risk",
      "wash_manipulation",
      "spike_exhaustion",
      "regime_stress",
    ] as const) {
      const brier = report.brier[key];
      const base = report.brierBaseRate[key];
      if (brier === null || base === null) throw new Error(`missing brier/base for ${key}`);
      expect(brier).toBeLessThan(base);
    }
  });

  it("blocks a 1-vs-19 split even when the total and the lift look great", async () => {
    const specs: SampleSpec[] = [{ stress: 0.9, pnl: 500, pattern: 0 }];
    for (let i = 0; i < 19; i++) specs.push({ stress: 0.1, pnl: -1, pattern: i });
    const report = await buildSystemOneReportKernel(
      specs.map((spec, i) => makeRow(i, spec)),
      {
        days: 30,
        minSamples: 20,
        threshold: 0.35,
        dailyBudgetUsd: 5,
        nowMs: NOW,
        closedPositionsInWindow: 20,
      },
    );
    expect(report.promotionChecks.minSamplesMet).toBe(true);
    expect(report.promotionChecks.perCohortMinSamples).toBe(false);
    expect(report.promotionChecks.positiveHighNetPnl).toBe(true);
    expect(report.readyForPromotion).toBe(false);
  });

  it("blocks a sum spoof: one huge high-cohort win cannot hide a win-rate collapse", async () => {
    const specs: SampleSpec[] = [{ stress: 0.9, pnl: 1000, pattern: 0 }];
    for (let i = 0; i < 9; i++) specs.push({ stress: 0.9, pnl: -10, pattern: i });
    for (let i = 0; i < 5; i++) specs.push({ stress: 0.1, pnl: 1, pattern: i });
    for (let i = 0; i < 5; i++) specs.push({ stress: 0.1, pnl: -3, pattern: i });
    const report = await happyReport(specs.map((spec, i) => makeRow(i, spec)));
    expect(report.promotionChecks.positiveHighNetPnl).toBe(true);
    expect(report.promotionChecks.positiveHighAvgPnl).toBe(true);
    expect(report.promotionChecks.avgPnlLift).toBe(true);
    expect(report.promotionChecks.profitFactorLift).toBe(true);
    expect(report.promotionChecks.winRateNonNegative).toBe(false);
    expect(report.promotionChecks.expectancyLift).toBe(false);
    expect(report.readyForPromotion).toBe(false);
  });

  it("blocks when any sample comes from a different model", async () => {
    const rows = happyRows();
    rows[0] = makeRow(0, { stress: 0.9, pnl: 2, pattern: 0, model: "other-model" });
    const report = await happyReport(rows);
    expect(report.promotionChecks.singleProviderModel).toBe(false);
    expect(report.readyForPromotion).toBe(false);
  });

  it("blocks when predictions lose to the base rate despite available labels", async () => {
    const report = await happyReport(happyRows({ flipPredictions: true }));
    expect(report.promotionChecks.calibrationAvailable).toBe(true);
    expect(report.promotionChecks.brierBeatsBaseRate).toBe(false);
    expect(report.readyForPromotion).toBe(false);
  });

  it("distinguishes an unwired label pipeline from wired-but-all-unknown", async () => {
    const base = makeRow(0, { stress: 0.9, pnl: 2, pattern: 0 });
    const unwired = await buildSystemOneReportKernel(
      [{ ...base, observedEvents: null, observedLabelsAtMs: null }],
      { days: 30, minSamples: 1, threshold: 0.35, dailyBudgetUsd: 5, nowMs: NOW },
    );
    expect(unwired.calibration.pipelineWired).toBe(false);
    expect(unwired.calibration.reason).toContain("unwired");

    const wiredUnknown = await buildSystemOneReportKernel(
      [
        {
          ...base,
          observedEvents: { drainRisk: null, washManipulation: null, spikeExhaustion: null },
          observedLabelsAtMs: NOW - 60_000,
        },
      ],
      { days: 30, minSamples: 1, threshold: 0.35, dailyBudgetUsd: 5, nowMs: NOW },
    );
    expect(wiredUnknown.calibration.pipelineWired).toBe(true);
    expect(wiredUnknown.calibration.available).toBe(false);
    expect(wiredUnknown.calibration.reason).toContain("wired but");
  });

  it("reports coverage over all closes separately from verdict linkage", async () => {
    const rows = happyRows();
    const unlinked: SystemOneReportVerdictRow = {
      ...makeRow(99, { stress: 0.1, pnl: 0, pattern: 0 }),
      id: 100,
      positionId: null,
      position: null,
    };
    const report = await buildSystemOneReportKernel([...rows, unlinked], {
      days: 30,
      minSamples: 20,
      threshold: 0.35,
      dailyBudgetUsd: 5,
      nowMs: NOW,
      closedPositionsInWindow: 40,
    });
    expect(report.coverage.closedLinked).toBe(20);
    expect(report.coverage.closedPositionsInWindow).toBe(40);
    expect(report.coverage.coverageRate).toBe(0.5);
    expect(report.coverage.linkedVerdicts).toBe(20);
    expect(report.coverage.verdictLinkageRate).toBeCloseTo(20 / 21, 10);
    expect(report.coverage.verdictLinkageRate).not.toBe(report.coverage.coverageRate);
  });
});

const cachedJudgments: SystemOneJudgments = {
  depositPick: "curve",
  depositConfidence: 0.8,
  depositShapeClearNoul: 0.7,
  toxicFlowNoul: 0.1,
  recoveryHoldNoul: 0.8,
  oorMeanRevertNoul: 0.7,
  drainRiskNoul: 0.9,
  washManipulationNoul: 0.8,
  spikeExhaustionNoul: 0.9,
  regimeStressNoul: 0.9,
  rotationWorthChurnNoul: 0.2,
  tokenLegitAmbiguousNoul: 0.7,
  proposalSanityNoul: 0.8,
  alertSeverity: "info",
  ok: true,
  failure: null,
  estimatedCostUsd: 0.001,
  providerAttempted: true,
};

describe("System One observed labels DB round-trip + ENTER linkage", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-systemone-calibration-"));
    dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("stamps snapshot-derived labels at close and scores a non-null Brier from the DB", async () => {
    // The close-annotation hook is registered by the advisory plugin host.
    createSystemOneAdvisoryHost();
    const openedAt = Date.now() - 3_600_000;
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const saveVerdict = db.saveSystemOneVerdict;
      const link = db.linkSystemOneVerdictsToPosition;
      if (saveVerdict === undefined || link === undefined) throw new Error("missing db methods");
      yield* db.savePosition(
        makePosition({
          positionId: "calib-pos-1",
          poolAddress: POOL,
          depositedUsd: 100,
          timestamp: openedAt,
        }),
      );
      for (const point of [
        snap(openedAt, 100_000, 10_000, 100),
        snap(openedAt + 600_000, 100_000, 600_000, 2_000),
        snap(openedAt + 1_200_000, 40_000, 1_000, 10),
      ]) {
        yield* db.saveSnapshot({
          poolAddress: POOL,
          timestamp: point.timestamp,
          activeBinId: 5000,
          tvlUsd: point.tvlUsd,
          volume24hUsd: point.volume24hUsd,
          fees24hUsd: point.fees24hUsd,
          apr: 60,
          currentPrice: 150,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          binArray: {
            lowerBinId: 4980,
            upperBinId: 5020,
            bins: [],
            activeBinId: 5000,
            binStep: 10,
            reservesKnown: true,
          },
          statsSource: "datapi",
        });
      }
      const verdictId = yield* saveVerdict({
        timestamp: openedAt + 1_000,
        cycleId: "cycle-calib",
        poolAddress: POOL,
        positionId: null,
        provider: "cloudflare-workers-ai",
        model: "clef-2",
        contractVersion: "2026-12-20.v3",
        statsSource: "datapi",
        feesMeasured: true,
        fromCache: false,
        cacheAgeMs: null,
        judgmentsJson: JSON.stringify(cachedJudgments),
        failure: null,
        estimatedCostUsd: 0.001,
        halveApplied: false,
        stressScore: 0.9,
        threshold: 0.35,
        providerAttempted: true,
      });
      yield* link({ verdictId, positionId: "calib-pos-1" });
      yield* db.closePosition("calib-pos-1", 5);
    });
    await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));

    const rows = readSystemOneReportRows(dbPath, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.observedLabelsAtMs).not.toBeNull();
    expect(rows[0]?.observedEvents).toEqual({
      drainRisk: true,
      washManipulation: true,
      spikeExhaustion: true,
    });

    const nowMs = Date.now();
    const report = await buildSystemOneReportKernel(rows, {
      days: 30,
      minSamples: 1,
      threshold: 0.35,
      dailyBudgetUsd: 5,
      nowMs,
      closedPositionsInWindow: readClosedPositionsInWindow(dbPath, nowMs - 30 * 86_400_000, nowMs),
    });
    expect(report.calibration.available).toBe(true);
    expect(report.calibration.pipelineWired).toBe(true);
    expect(report.brier.drain_risk).toBeCloseTo(0.01, 10);
    expect(report.coverage).toMatchObject({
      closedLinked: 1,
      closedPositionsInWindow: 1,
      coverageRate: 1,
    });
  });

  function fakeRuntime(db: import("../engine/services.js").DbApi) {
    // SAFETY: the advisory host reads just config/db; every other runtime
    // member stays untouched by this fixture.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions
    const rt = {
      config: {
        systemOneEnabled: true,
        systemOneProvider: "cloudflare-workers-ai",
        systemOneModel: "clef-2",
        cloudflareAccountId: "acct",
        cloudflareApiToken: "tok",
        systemOneStressHalveThreshold: 0.35,
      },
      db,
      advisoryHost: createSystemOneAdvisoryHost(),
    } as unknown as LiveProgramRuntime;
    return rt;
  }

  it("links a fresh cycle verdict on any executed ENTER and copies it for a second position", async () => {
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const saveVerdict = db.saveSystemOneVerdict;
      if (saveVerdict === undefined) throw new Error("missing saveSystemOneVerdict");
      for (const positionId of ["link-pos-a", "link-pos-b"]) {
        yield* db.savePosition(makePosition({ positionId, poolAddress: POOL }));
      }
      yield* saveVerdict({
        timestamp: Date.now() - 5_000,
        cycleId: "cycle-link",
        poolAddress: POOL,
        positionId: null,
        provider: "cloudflare-workers-ai",
        model: "clef-2",
        contractVersion: "2026-12-20.v3",
        statsSource: "datapi",
        feesMeasured: true,
        fromCache: false,
        cacheAgeMs: null,
        judgmentsJson: JSON.stringify(cachedJudgments),
        failure: null,
        estimatedCostUsd: 0.001,
        halveApplied: false,
        stressScore: 0.9,
        threshold: 0.35,
        providerAttempted: true,
      });
      const rt = fakeRuntime(db);
      const host = rt.advisoryHost;
      if (host === null) throw new Error("missing advisory host");
      yield* host.recordEnteredPosition(rt, {
        cycleId: "cycle-link",
        poolAddress: POOL,
        positionIds: ["link-pos-a"],
        ladderPairId: undefined,
        sizingVerdictId: null,
      });
      yield* host.recordEnteredPosition(rt, {
        cycleId: "cycle-link",
        poolAddress: POOL,
        positionIds: ["link-pos-b"],
        ladderPairId: undefined,
        sizingVerdictId: null,
      });
    });
    await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));

    const rows = readSystemOneReportRows(dbPath, 0);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.positionId))).toEqual(
      new Set(["link-pos-a", "link-pos-b"]),
    );
    const copy = rows.find((row) => row.positionId === "link-pos-b");
    expect(copy?.fromCache).toBe(true);
  });

  it("persists a linked from_cache consumption row for a cache-hit ENTER with no cycle verdict", async () => {
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(makePosition({ positionId: "cache-pos", poolAddress: POOL }));
      const rt = fakeRuntime(db);
      const host = rt.advisoryHost;
      if (host === null) throw new Error("missing advisory host");
      seedSystemOneCachedConsult(host, `cycle-cache:${POOL}`, {
        judgments: cachedJudgments,
        cacheAgeMs: 120_000,
        cacheKey: "cache-key-1",
        statsSource: "datapi",
        feesMeasured: true,
        threshold: 0.35,
      });
      yield* host.recordEnteredPosition(rt, {
        cycleId: "cycle-cache",
        poolAddress: POOL,
        positionIds: ["cache-pos"],
        ladderPairId: undefined,
        sizingVerdictId: null,
      });
    });
    await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));

    const rows = readSystemOneReportRows(dbPath, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ positionId: "cache-pos", fromCache: true, failure: null });
  });
});
