import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import {
  DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS,
  advancePositionRangeStats,
  computeGeometricHalfWidthPct,
  computeGeometricTotalWidthPct,
  estimateEmpiricalTimeInRange,
  minBinStepForRangeHalfWidthPct,
  parsePositionRangeStats,
  positionRangeStatsMetadataKey,
  rangeWidthGateCheck,
  resetPositionRangeStats,
  timeInRangeFractionFromStats,
} from "../engine/range-stats.js";
import { expectedEnterProfitUsd } from "../engine/fee-capture.js";
import { computePositionAnalytics } from "../engine/pnl.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

const POOL = "RangeStatsPool11111111111111111111111111111111";

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("estimateEmpiricalTimeInRange (rolling-origin estimator)", () => {
  it("returns a conservative prior strictly below 1 on cold start — never silent 1.0", () => {
    const short = estimateEmpiricalTimeInRange({
      activeBinSeries: [5000, 5000, 5000],
      halfWidthBins: 10,
    });
    expect(short.empirical).toBe(false);
    expect(short.sampleCount).toBe(2);
    expect(short.timeInRangePct).toBe(0.65);
    expect(short.timeInRangePct).toBeLessThan(1);

    const custom = estimateEmpiricalTimeInRange({
      activeBinSeries: [5000, 5000, 5000],
      halfWidthBins: 10,
      coldStartPrior: 0.4,
    });
    expect(custom.empirical).toBe(false);
    expect(custom.timeInRangePct).toBe(0.4);

    // A configured prior is never allowed to silently become 1.0.
    const clamped = estimateEmpiricalTimeInRange({
      activeBinSeries: [],
      halfWidthBins: 10,
      coldStartPrior: 1,
    });
    expect(clamped.empirical).toBe(false);
    expect(clamped.timeInRangePct).toBeLessThan(1);
  });

  it("measures the fraction of subsequent snapshots inside a hypothetical range", () => {
    // Three blocks in-range at 5000, three blocks 100 bins out at 5100; the
    // estimator should land around 50% OOR, not 100%.
    const series = [5000, 5000, 5000, 5100, 5100, 5100, 5000, 5000, 5000, 5100, 5100, 5100];
    const est = estimateEmpiricalTimeInRange({
      activeBinSeries: series,
      halfWidthBins: 5,
    });
    expect(est.empirical).toBe(true);
    expect(est.sampleCount).toBe(series.length - 1);
    expect(est.timeInRangePct).toBeGreaterThan(0.4);
    expect(est.timeInRangePct).toBeLessThan(0.6);
  });

  it("fails safe to cold-start prior on non-finite/negative inputs", () => {
    for (const bad of [
      { activeBinSeries: [5000, Number.NaN], halfWidthBins: 5 },
      { activeBinSeries: [5000, 5000], halfWidthBins: -1 },
      { activeBinSeries: [5000, 5000], halfWidthBins: Number.POSITIVE_INFINITY },
    ]) {
      const result = estimateEmpiricalTimeInRange({ ...bad, coldStartPrior: 0.5 });
      expect(result.empirical).toBe(false);
      expect(result.timeInRangePct).toBe(0.5);
    }
  });
});

describe("computeGeometricTotalWidthPct / rangeWidthGateCheck", () => {
  it("computes the exact geometric total width formula", () => {
    for (const [halfWidth, binStep] of [
      [34, 4],
      [20, 10],
      [15, 100],
      [5, 200],
    ] as const) {
      const expected = ((1 + binStep / 10_000) ** (2 * halfWidth) - 1) * 100;
      expect(computeGeometricTotalWidthPct(halfWidth, binStep)).toBeCloseTo(expected, 12);
    }
    expect(computeGeometricTotalWidthPct(0, 10)).toBe(0);
    expect(computeGeometricTotalWidthPct(10, 0)).toBe(0);
    expect(computeGeometricTotalWidthPct(-1, 10)).toBe(0);
    expect(computeGeometricTotalWidthPct(Number.NaN, 10)).toBe(0);
  });

  it("rejects a fine-binStep range truncated by the 70-bin cap", () => {
    // binStep 4 + 5%/side needs ~122 bins; the venue cap is 34 half-width.
    const gate = rangeWidthGateCheck({
      binStep: 4,
      halfWidthBins: 34,
      minRangeHalfWidthPct: 5,
    });
    expect(gate.ok).toBe(false);
    expect(gate.totalWidthPct).toBeLessThan(gate.requiredTotalWidthPct);
    expect(gate.requiredHalfWidthBins).toBeGreaterThan(34);
    expect(gate.reason).toContain("[range-width]");
    expect(gate.reason).toContain("70-bin");
  });

  it("passes a coarse-binStep range that satisfies the coverage floor", () => {
    const gate = rangeWidthGateCheck({
      binStep: 100,
      halfWidthBins: 15,
      minRangeHalfWidthPct: 5,
    });
    expect(gate.ok).toBe(true);
    expect(gate.reason).toBeNull();
    // Disabled floor always passes.
    expect(rangeWidthGateCheck({ binStep: 4, halfWidthBins: 1, minRangeHalfWidthPct: 0 }).ok).toBe(
      true,
    );
  });

  it("computes per-side geometric coverage for a half-width", () => {
    expect(computeGeometricHalfWidthPct(34, 20)).toBeCloseTo(7.032, 2);
    expect(computeGeometricHalfWidthPct(34, 66)).toBeGreaterThanOrEqual(25);
    expect(computeGeometricHalfWidthPct(0, 20)).toBe(0);
    expect(computeGeometricHalfWidthPct(34, 0)).toBe(0);
    expect(computeGeometricHalfWidthPct(-1, 20)).toBe(0);
    expect(computeGeometricHalfWidthPct(Number.NaN, 20)).toBe(0);
  });

  it("derives the exact minimum binStep a coverage floor needs under the 70-bin cap", () => {
    // Default 5% each side at half-width 34 bins -> binStep 15; 10% -> 29;
    // 25% (the live prism-new mismatch) -> 66, impossible for binStep <= 50;
    // 50% (the clamp ceiling) -> 120.
    expect(minBinStepForRangeHalfWidthPct(5)).toBe(15);
    expect(minBinStepForRangeHalfWidthPct(10)).toBe(29);
    expect(minBinStepForRangeHalfWidthPct(25)).toBe(66);
    expect(minBinStepForRangeHalfWidthPct(50)).toBe(120);
    // The implied minimum binStep actually clears the requested coverage.
    for (const pct of [5, 10, 25, 50]) {
      const step = minBinStepForRangeHalfWidthPct(pct)!;
      expect(computeGeometricHalfWidthPct(34, step)).toBeGreaterThanOrEqual(pct - 1e-9);
    }
    // A wider venue cap needs a smaller binStep (defaults preserve 70 -> 34).
    expect(minBinStepForRangeHalfWidthPct(25, 100)).toBeLessThan(66);
    expect(minBinStepForRangeHalfWidthPct(25, 70)).toBe(66);
    // Off/invalid floors have no requirement.
    expect(minBinStepForRangeHalfWidthPct(0)).toBeNull();
    expect(minBinStepForRangeHalfWidthPct(-1)).toBeNull();
    expect(minBinStepForRangeHalfWidthPct(Number.NaN)).toBeNull();
    expect(minBinStepForRangeHalfWidthPct(25, 1)).toBeNull();
    // Monotone in the requested coverage floor.
    for (let pct = 1; pct < 50; pct++) {
      expect(minBinStepForRangeHalfWidthPct(pct + 1)!).toBeGreaterThanOrEqual(
        minBinStepForRangeHalfWidthPct(pct)!,
      );
    }
  });
});

describe("OOR truth in expectedEnterProfitUsd", () => {
  it("rejects a ~50%-OOR range when fees do not cover costs (old timeInRangePct=1 passed)", () => {
    const series = [5000, 5000, 5000, 5100, 5100, 5100, 5000, 5000, 5000, 5100, 5100, 5100];
    const estimate = estimateEmpiricalTimeInRange({ activeBinSeries: series, halfWidthBins: 5 });
    expect(estimate.empirical).toBe(true);
    expect(estimate.timeInRangePct).toBeGreaterThan(0.4);
    expect(estimate.timeInRangePct).toBeLessThan(0.6);

    const params = {
      // Capped-concentration fallback share = (50/100_000) × 5 = 0.0025;
      // $300/day gross clears the round trip at 100% time-in-range and fails
      // at the empirical ~50% OOR fraction.
      dailyFeesUsd: 300,
      positionSizeUsd: 50,
      poolTvlUsd: 100_000,
      rangeHalfWidthBins: 5,
      binStep: 20,
      volatilityStddev: 0,
      holdingDays: 1,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      txCostUsd: 0.001,
    };
    const overstated = expectedEnterProfitUsd({ ...params, timeInRangePct: 1 });
    const honest = expectedEnterProfitUsd({
      ...params,
      timeInRangePct: estimate.timeInRangePct,
    });
    expect(overstated).not.toBeNull();
    expect(honest).not.toBeNull();
    expect(overstated!).toBeGreaterThan(0);
    expect(honest!).toBeLessThanOrEqual(0);
  });
});

describe("realized lifetime range counters", () => {
  it("accumulates inRangeMs/trackedRangeMs and resets cleanly", () => {
    const started = advancePositionRangeStats(null, { nowMs: 1_000, inRange: true });
    expect(started).toEqual({ inRangeMs: 0, trackedRangeMs: 0, lastObservedAtMs: 1_000 });
    const inRange = advancePositionRangeStats(started, { nowMs: 61_000, inRange: true });
    expect(inRange).toEqual({
      inRangeMs: 60_000,
      trackedRangeMs: 60_000,
      lastObservedAtMs: 61_000,
    });
    const oor = advancePositionRangeStats(inRange, { nowMs: 121_000, inRange: false });
    expect(oor.inRangeMs).toBe(60_000);
    expect(oor.trackedRangeMs).toBe(120_000);
    expect(timeInRangeFractionFromStats(oor)).toBeCloseTo(0.5, 10);
    expect(resetPositionRangeStats(999_000)).toEqual({
      inRangeMs: 0,
      trackedRangeMs: 0,
      lastObservedAtMs: 999_000,
    });
    // Clock skew never moves the timestamp backwards or adds negative time.
    const skewed = advancePositionRangeStats(oor, { nowMs: 100_000, inRange: true });
    expect(skewed).toEqual(oor);
  });

  it("requires the minimum observation window before trusting realized time-in-range", () => {
    const windowMs = 15 * 60_000;
    expect(DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS).toBe(windowMs);
    const oneMinuteOor = { inRangeMs: 0, trackedRangeMs: 60_000, lastObservedAtMs: 60_000 };
    // Backwards-compatible default (no minimum) still sees the 60s snapshot.
    expect(timeInRangeFractionFromStats(oneMinuteOor)).toBe(0);
    expect(timeInRangeFractionFromStats(oneMinuteOor, windowMs)).toBeNull();
    expect(
      timeInRangeFractionFromStats(
        { inRangeMs: 0, trackedRangeMs: windowMs - 1, lastObservedAtMs: windowMs },
        windowMs,
      ),
    ).toBeNull();
    expect(
      timeInRangeFractionFromStats(
        { inRangeMs: 0, trackedRangeMs: windowMs, lastObservedAtMs: windowMs },
        windowMs,
      ),
    ).toBe(0);
    expect(
      timeInRangeFractionFromStats(
        { inRangeMs: windowMs / 2, trackedRangeMs: windowMs, lastObservedAtMs: windowMs },
        windowMs,
      ),
    ).toBeCloseTo(0.5, 10);
  });

  it("parses persisted metadata fail-closed on malformed shapes", () => {
    expect(parsePositionRangeStats(null)).toBeNull();
    expect(parsePositionRangeStats("{bad")).toBeNull();
    expect(parsePositionRangeStats(JSON.stringify({ inRangeMs: -1 }))).toBeNull();
    expect(
      parsePositionRangeStats(
        JSON.stringify({ inRangeMs: 5, trackedRangeMs: 10, lastObservedAtMs: 7 }),
      ),
    ).toEqual({
      inRangeMs: 5,
      trackedRangeMs: 10,
      lastObservedAtMs: 7,
    });
  });

  it("uses realized counters in computePositionAnalytics with legacy fallback", () => {
    const now = 1_700_000_000_000;
    const base = {
      depositedUsd: 1000,
      currentValueUsd: 1000,
      cumulativeFeesClaimedUsd: 0,
      entryPriceUsd: 100,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      openedAtMs: now - 100_000,
      outOfRangeSinceMs: now - 50_000,
    };
    // Legacy fallback: 50% based on current OOR stint.
    const legacy = computePositionAnalytics(base, 100, now);
    expect(legacy.timeInRangePct).toBeCloseTo(50, 6);
    // Realized counters: 90% lifetime in-range.
    const realized = computePositionAnalytics(
      { ...base, inRangeMs: 90_000, trackedRangeMs: 100_000 },
      100,
      now,
    );
    expect(realized.timeInRangePct).toBeCloseTo(90, 6);
    // Counters present but not yet observed (tracked 0) fall back.
    const unobserved = computePositionAnalytics(
      { ...base, inRangeMs: 0, trackedRangeMs: 0 },
      100,
      now,
    );
    expect(unobserved.timeInRangePct).toBeCloseTo(50, 6);
  });
});

// ─── Property tests ──────────────────────────────────────────────────────────

describe("property: range stats invariants", () => {
  it("time-in-range is bounded in [0,1] and monotone in half-width", async () => {
    const seriesArb = fc.array(fc.integer({ min: 4800, max: 5200 }), {
      minLength: 0,
      maxLength: 30,
    });
    await fc.assert(
      fc.property(
        seriesArb,
        fc.integer({ min: 0, max: 60 }),
        fc.integer({ min: 0, max: 60 }),
        (activeBinSeries, a, b) => {
          const halfLo = Math.min(a, b);
          const halfHi = Math.max(a, b);
          const lo = estimateEmpiricalTimeInRange({ activeBinSeries, halfWidthBins: halfLo });
          const hi = estimateEmpiricalTimeInRange({ activeBinSeries, halfWidthBins: halfHi });
          expect(lo.timeInRangePct).toBeGreaterThanOrEqual(0);
          expect(lo.timeInRangePct).toBeLessThanOrEqual(1);
          expect(hi.timeInRangePct).toBeGreaterThanOrEqual(0);
          expect(hi.timeInRangePct).toBeLessThanOrEqual(1);
          if (!lo.empirical) expect(lo.timeInRangePct).toBeLessThan(1);
          if (!hi.empirical) expect(hi.timeInRangePct).toBeLessThan(1);
          expect(hi.timeInRangePct + 1e-12).toBeGreaterThanOrEqual(lo.timeInRangePct);
          if (lo.empirical && hi.empirical) expect(hi.sampleCount).toBe(lo.sampleCount);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("geometric width is non-negative and monotone in both half-width and bin step", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 100 }),
        (binStep, a, b) => {
          const halfLo = Math.min(a, b);
          const halfHi = Math.max(a, b);
          const lo = computeGeometricTotalWidthPct(halfLo, binStep);
          const hi = computeGeometricTotalWidthPct(halfHi, binStep);
          expect(lo).toBeGreaterThanOrEqual(0);
          expect(hi).toBeGreaterThanOrEqual(lo);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("realized counters keep inRangeMs <= trackedRangeMs and fraction in [0,1]", async () => {
    const observationArb = fc.record({
      deltaMs: fc.integer({ min: 0, max: 600_000 }),
      inRange: fc.boolean(),
    });
    await fc.assert(
      fc.property(fc.array(observationArb, { minLength: 1, maxLength: 40 }), (observations) => {
        let now = 1_000_000;
        let stats = advancePositionRangeStats(null, { nowMs: now, inRange: true });
        for (const observation of observations) {
          now += observation.deltaMs;
          stats = advancePositionRangeStats(stats, { nowMs: now, inRange: observation.inRange });
          expect(stats.inRangeMs).toBeGreaterThanOrEqual(0);
          expect(stats.trackedRangeMs).toBeGreaterThanOrEqual(stats.inRangeMs);
          const fraction = timeInRangeFractionFromStats(stats);
          if (fraction !== null) {
            expect(fraction).toBeGreaterThanOrEqual(0);
            expect(fraction).toBeLessThanOrEqual(1);
          }
        }
        const roundTripped = parsePositionRangeStats(JSON.stringify(stats));
        expect(roundTripped).toEqual(stats);
      }),
      { numRuns: 150 },
    );
  });
});

// ─── E2E: tracker persists realized counters in position metadata ────────────

describe("program metadata tracking (E2E)", () => {
  it("persists lifetime inRangeMs/trackedRangeMs across a scan cycle", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: makePool({
          address: POOL,
          activeBinId: 5000,
        }),
      }),
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL })),
      },
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: true,
        paperPortfolioUsd: 10_000,
        minPoolTvlUsd: 10_000,
      },
    });
    const positionId = "paper-range-track";
    const seeded = makePosition({
      poolAddress: POOL,
      positionId,
      lowerBinId: 4980,
      upperBinId: 5020,
      activeBinId: 5000,
      depositedUsd: 100,
      currentValueUsd: 100,
      timestamp: Date.now() - 120_000,
    });
    const startedAt = Date.now();
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(seeded);
      yield* db.setMetadata(
        positionRangeStatsMetadataKey(positionId),
        JSON.stringify({
          inRangeMs: 30_000,
          trackedRangeMs: 60_000,
          lastObservedAtMs: startedAt - 60_000,
        }),
      );
      yield* runProgramCycle(program);
      return yield* db.getMetadata(positionRangeStatsMetadataKey(positionId));
    });
    const raw = await Effect.runPromise(
      asOwner<Effect.Effect<string | null, Error, never>>(Effect.provide(test, layer)),
    );
    const stats = parsePositionRangeStats(raw);
    expect(stats).not.toBeNull();
    expect(stats!.trackedRangeMs).toBeGreaterThanOrEqual(120_000);
    expect(stats!.inRangeMs).toBeGreaterThanOrEqual(90_000);
    expect(stats!.inRangeMs).toBeLessThanOrEqual(stats!.trackedRangeMs);
  }, 20_000);
});

// ─── E2E: geometric width gate skips ENTER/Rebalance audited ─────────────────

describe("range-width gate in program (E2E)", () => {
  it("skips a fine-binStep ENTER that the 70-bin cap truncates below the coverage floor", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: makePool({
          address: POOL,
          binStep: 4,
          tvlUsd: 100_000,
          fees24hUsd: 300,
          volume24hUsd: 30_000,
        }),
      }),
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({
              address: POOL,
              tvlUsd: 200_000,
              volume24hUsd: 40_000,
              fees24hUsd: 400,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: true,
        paperPortfolioUsd: 10_000,
        minPoolTvlUsd: 10_000,
        minRangeHalfWidthPct: 5,
        volatilityAdaptiveRanges: false,
        entryRangeHalfWidthBins: 0,
        maxRebalanceRangeBins: 200,
      },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(100);
    });
    const decisions = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{ action: string; reasoning: string; executed: boolean }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(
      decisions.some(
        (d) => d.action === "ENTER" && !d.executed && d.reasoning.includes("[range-width]"),
      ),
    ).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 20_000);
});
