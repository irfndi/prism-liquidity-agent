/**
 * Parity-grade tests for the integer cross-multiplied bin-utilization compares
 * (F7): the pre-filter (strict `<`) and candidate floor (strict `>`) must equal
 * the previous float-quotient decisions everywhere, unknown provenance keeps
 * its skip/fail-closed semantics, and the replay capture override keeps its
 * legacy float fallback.
 */
import { replayVolumeAuthFeeBandForPool } from "../scripts/blood/oracle-replay-ops-market-guards.js";
import { describe, expect, it } from "vitest";
import {
  DLMMStrategy,
  evaluateCandidateGates,
  preFilterFailures,
} from "../engine/strategy-service.js";
import { binUtilizationThresholdBps } from "../engine/bin-utilization.js";

// Frozen oracle predicates (the production comparison is the Blood kernel).
const binUtilizationBelowBps = (
  activeCount: number,
  totalBins: number,
  thresholdBps: number,
): boolean => totalBins > 0 && activeCount * 10_000 < thresholdBps * totalBins;
const binUtilizationAboveBps = (
  activeCount: number,
  totalBins: number,
  thresholdBps: number,
): boolean => totalBins > 0 && activeCount * 10_000 > thresholdBps * totalBins;
import type { BacktestConfig } from "../ops/backtest.js";
import { runBacktestFromTicks, snapshotsToTicks } from "../ops/backtest.js";
import type { BinArray, PoolSnapshot } from "../engine/types.js";
import { hasMeasuredVolume } from "../engine/types.js";
import { makeBinArray, makePool } from "./helpers.js";

/** Deterministic seeded generator (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("binUtilizationThresholdBps conversion", () => {
  it("maps bps-grid thresholds exactly", async () => {
    expect(binUtilizationThresholdBps(0)).toBe(0);
    expect(binUtilizationThresholdBps(0.3)).toBe(3000);
    expect(binUtilizationThresholdBps(0.4)).toBe(4000);
    expect(binUtilizationThresholdBps(0.3333)).toBe(3333);
    expect(binUtilizationThresholdBps(1)).toBe(10_000);
    expect(binUtilizationThresholdBps(0.30001)).toBe(3000);
    expect(binUtilizationThresholdBps(0.39999)).toBe(4000);
  });

  it("documents the off-bps-grid band where integer and float legitimately differ", async () => {
    // 0.40001 rounds to 4000 bps; a ratio inside the half-bp band
    // (0.4, 0.40001] compares as above 0.4 in integer but below the configured
    // 0.40001 in float. Only ratios within 0.5 bp of an off-grid threshold can
    // differ; bps-grid thresholds are exact.
    const offGridThreshold = 0.40001;
    expect(binUtilizationThresholdBps(offGridThreshold)).toBe(4000);
    expect(binUtilizationAboveBps(80_001, 200_000, 4000)).toBe(true);
    expect(binUtilizationBelowBps(80_001, 200_000, 4000)).toBe(false);
  });
});

describe("seeded integer-vs-float sweep", () => {
  it("agrees for every count pair on the bps grid", async () => {
    const thresholdsBps = [0, 1, 100, 1000, 2500, 3000, 3333, 4000, 5000, 6000, 7500, 9000, 10_000];
    for (let total = 1; total <= 120; total += 1) {
      for (let active = 0; active <= total; active += 1) {
        const ratio = active / total;
        for (const bps of thresholdsBps) {
          const threshold = bps / 10_000;
          expect(
            binUtilizationBelowBps(active, total, bps),
            `${active}/${total} < ${threshold}`,
          ).toBe(ratio < threshold);
          expect(
            binUtilizationAboveBps(active, total, bps),
            `${active}/${total} > ${threshold}`,
          ).toBe(ratio > threshold);
        }
      }
    }
  });

  it("agrees on a seeded sweep across large totals and bps-grid thresholds", async () => {
    const rand = seeded(0x7f11);
    for (let i = 0; i < 20_000; i += 1) {
      const total = 1 + Math.floor(rand() * 100_000);
      const active = Math.floor(rand() * (total + 1));
      const bps = Math.floor(rand() * 10_001);
      const threshold = bps / 10_000;
      const ratio = active / total;
      expect(binUtilizationBelowBps(active, total, bps)).toBe(ratio < threshold);
      expect(binUtilizationAboveBps(active, total, bps)).toBe(ratio > threshold);
    }
  });

  it("keeps zero total, zero active, full utilization and exact boundaries exact", async () => {
    expect(binUtilizationBelowBps(0, 0, 3000)).toBe(false);
    expect(binUtilizationAboveBps(0, 0, 4000)).toBe(false);
    expect(binUtilizationBelowBps(10, 0, 3000)).toBe(false);
    // Zero active: below any positive threshold, never above.
    expect(binUtilizationBelowBps(0, 10, 3000)).toBe(true);
    expect(binUtilizationAboveBps(0, 10, 4000)).toBe(false);
    // Full utilization: never below ≤1, above any floor < 1.
    expect(binUtilizationBelowBps(10, 10, 10_000)).toBe(false);
    expect(binUtilizationAboveBps(10, 10, 4000)).toBe(true);
    expect(binUtilizationAboveBps(10, 10, 10_000)).toBe(false);
    // Exact 0.3 / 0.4 boundaries are strict: neither below nor above.
    for (const [active, total] of [
      [3, 10],
      [6, 20],
      [2, 5],
      [4, 10],
    ] as const) {
      const bps = active === 3 || active === 6 ? 3000 : 4000;
      expect(binUtilizationBelowBps(active, total, bps)).toBe(false);
      expect(binUtilizationAboveBps(active, total, bps)).toBe(false);
      expect(active / total < bps / 10_000).toBe(false);
      expect(active / total > bps / 10_000).toBe(false);
    }
  });
});

describe("integer counts on the production path", () => {
  function partialBinArray(stocked: number, total: number): BinArray {
    return {
      lowerBinId: 5000 - total,
      upperBinId: 5000 + total,
      activeBinId: 5000,
      bins: Array.from({ length: total }, (_, i) => ({
        binId: 5000 - total + i,
        price: 150,
        reserveX: i < stocked ? 1_000n : 0n,
        reserveY: i < stocked ? 1_000n : 0n,
        liquiditySupply: i < stocked ? 1_000_000n : 0n,
      })),
    };
  }

  it("computeMetrics carries the integer count pair alongside the scalar", async () => {
    const metrics = DLMMStrategy.computeMetrics(
      makePool(),
      partialBinArray(12, 40),
      0,
      undefined,
      false,
      replayVolumeAuthFeeBandForPool(makePool()),
    );
    expect(metrics.binUtilizationActive).toBe(12);
    expect(metrics.binUtilizationTotal).toBe(40);
    expect(metrics.binUtilization).toBe(12 / 40);
    expect(metrics.binUtilizationKnown).toBe(true);
  });

  it("omits the counts for unknown reserves, empty bins and a replay override", async () => {
    const unknown = makeBinArray();
    unknown.reservesKnown = false;
    const unknownMetrics = DLMMStrategy.computeMetrics(
      makePool(),
      unknown,
      0,
      undefined,
      false,
      replayVolumeAuthFeeBandForPool(makePool()),
    );
    expect(unknownMetrics.binUtilizationKnown).toBe(false);
    expect(unknownMetrics.binUtilizationActive).toBeUndefined();
    expect(unknownMetrics.binUtilizationTotal).toBeUndefined();

    const empty: BinArray = {
      lowerBinId: 4980,
      upperBinId: 5019,
      bins: [],
      activeBinId: 5000,
      binUtilizationOverride: 0.5,
    };
    const overrideMetrics = DLMMStrategy.computeMetrics(
      makePool(),
      empty,
      0,
      undefined,
      false,
      replayVolumeAuthFeeBandForPool(makePool()),
    );
    expect(overrideMetrics.binUtilizationKnown).toBe(true);
    expect(overrideMetrics.binUtilization).toBe(0.5);
    expect(overrideMetrics.binUtilizationActive).toBeUndefined();
    expect(overrideMetrics.binUtilizationTotal).toBeUndefined();
  });

  it("preFilterFailures compares counts cross-multiplied and unknown stays skipped", async () => {
    const base = {
      tvlUsd: 100_000,
      authScore: 0.8,
      binUtilization: 0.2,
      minTvlUsd: 10_000,
      minAuthScore: 0.55,
      minBinUtilization: 0.3,
    };
    expect(
      preFilterFailures({ ...base, binUtilizationActive: 2, binUtilizationTotal: 10 }).join(";"),
    ).toContain("bin-utilization");
    expect(
      preFilterFailures({
        ...base,
        binUtilization: 0.3,
        binUtilizationActive: 3,
        binUtilizationTotal: 10,
      }),
    ).toEqual([]);
    expect(
      preFilterFailures({
        ...base,
        binUtilizationActive: 2,
        binUtilizationTotal: 10,
        binUtilizationKnown: false,
      }),
    ).toEqual([]);
    // Legacy scalar path (no counts) behaves as before.
    expect(preFilterFailures({ ...base, binUtilization: 0.29 }).join(";")).toContain(
      "bin-utilization",
    );
  });

  it("evaluateCandidateGates uses counts, strict > 0.4, and fails closed on unknown", async () => {
    const base = [true, 5, 1.2, true, 0.9, 0.85, true, 0.4, 200_000, 25_000, 900] as const;
    const atBoundary = evaluateCandidateGates(...base, 2, 5, undefined, undefined, undefined, {
      binUtilizationPasses: false,
    });
    expect(atBoundary.passed).toBe(false);
    expect(atBoundary.failures.map((f) => f.leg)).toContain("binUtilization");
    const above = evaluateCandidateGates(...base, 3, 5, undefined, undefined, undefined, {
      binUtilizationPasses: true,
    });
    expect(above.passed).toBe(true);
    const unknown = evaluateCandidateGates(
      true,
      5,
      1.2,
      true,
      0.9,
      0.85,
      false,
      1,
      200_000,
      25_000,
      900,
      5,
      5,
    );
    expect(unknown.passed).toBe(false);
    expect(unknown.failures.map((f) => f.leg)).toContain("binUtilization");
    // Integer and float paths agree across shapes on the bps grid.
    for (const [active, total] of [
      [0, 10],
      [3, 10],
      [4, 10],
      [5, 10],
      [10, 10],
    ] as const) {
      const withCounts = evaluateCandidateGates(
        ...base,
        active,
        total,
        undefined,
        undefined,
        undefined,
        { binUtilizationPasses: active * 10_000 > 4000 * total },
      ).passed;
      const withFloat = evaluateCandidateGates(
        true,
        5,
        1.2,
        true,
        0.9,
        0.85,
        true,
        active / total,
        200_000,
        25_000,
        900,
      ).passed;
      expect(withCounts, `${active}/${total}`).toBe(withFloat);
    }
  });

  it("replay full-bin pre-filter forwards counts and matches live at an off-grid threshold", async () => {
    const binArray = partialBinArray(24, 40);
    const snapshots: PoolSnapshot[] = [0, 600_000, 1_200_000].map((offset) => ({
      poolAddress: "BinUtilReplayPool1111111111111111111111111111",
      timestamp: 1_800_000_000_000 + offset,
      activeBinId: 5000,
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      currentPrice: 150,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      binArray,
      statsSource: "datapi",
    }));
    const ticks = snapshotsToTicks(snapshots);
    const first = ticks[0]!;
    const metrics = DLMMStrategy.computeMetrics(
      first.pool,
      first.binArray,
      0,
      undefined,
      false,
      replayVolumeAuthFeeBandForPool(first.pool),
    );
    expect(metrics.binUtilizationActive).toBe(24);
    expect(metrics.binUtilizationTotal).toBe(40);
    // 24/40 = 0.6 is below 0.60001 in float but on the integer boundary
    // (0.60001 rounds to 6000 bps, so 24×10000 == 6000×40).
    const livePass = DLMMStrategy.passesPreFilter(
      first.pool,
      metrics.volumeAuthenticity,
      metrics.binUtilization,
      25_000,
      0.7,
      0.60001,
      hasMeasuredVolume(metrics),
      metrics.binUtilizationKnown,
      metrics.volumeAuthenticityMilli,
      metrics.binUtilizationActive,
      metrics.binUtilizationTotal,
    );
    expect(livePass).toBe(true);
    const config: BacktestConfig = {
      halfWidth: 10,
      driftThreshold: 0.1,
      minHoldTicks: 2,
      minNetBenefitUsd: 0,
      maxRebalances: 5,
      maxPositionsPerPool: 2,
      minPoolTvlUsd: 25_000,
      minBinUtilization: 0.60001,
      // Default fixture fees ($300/day) clear the round trip over 2 days under
      // the capped active-bin share; isolate the bin-utilization boundary.
      expectedProfitHoldingMs: 2 * 86_400_000,
    };
    const result = await runBacktestFromTicks(ticks, config);
    expect(result.admitted ?? 0).toBeGreaterThan(0);
    expect(result.rejectionsByReason?.["[bin-util-gate]"] ?? 0).toBe(0);
  });

  it("replay capture override still decides through the legacy float compare", async () => {
    const empty: BinArray = {
      lowerBinId: 4980,
      upperBinId: 5019,
      bins: [],
      activeBinId: 5000,
      binUtilizationOverride: 0.5,
    };
    const metrics = DLMMStrategy.computeMetrics(
      makePool(),
      empty,
      0,
      undefined,
      false,
      replayVolumeAuthFeeBandForPool(makePool()),
    );
    const verdict = evaluateCandidateGates(
      true,
      5,
      1.2,
      true,
      0.9,
      0.85,
      metrics.binUtilizationKnown,
      metrics.binUtilization,
      200_000,
      25_000,
      900,
      metrics.binUtilizationActive,
      metrics.binUtilizationTotal,
    );
    expect(verdict.passed).toBe(true);
  });
});
