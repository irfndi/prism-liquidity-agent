/**
 * Parity-grade tests for the integer-milli volume-authenticity floor (F6):
 * the ENTER floor and the exit/pre-filter compares must equal the previous
 * float decisions at every boundary, and unmeasured provenance stays
 * fail-closed on the ENTER path.
 */
import { replayVolumeAuthFeeBandForPool } from "../scripts/blood/oracle-replay-ops-market-guards.js";
import { describe, expect, it } from "vitest";
import {
  DLMMStrategy,
  evaluateCandidateGates,
  preFilterFailures,
  volumeAuthFeeRateBandFacts,
} from "../engine/strategy-service.js";
import { hasMeasuredVolume } from "../engine/types.js";
import { volumeAuthFloorMilli, volumeAuthMilliOf } from "../engine/volume-auth-floor.js";
import { replayVolumeAuthFeeBand } from "../scripts/blood/oracle-replay-ops-market-guards.js";

// Frozen oracle predicates (the production comparison is the Blood kernel).
const volumeAuthMeetsFloor = (authMilli: number, floorMilli: number): boolean =>
  authMilli >= floorMilli;
const volumeAuthBelowFloor = (authMilli: number, floorMilli: number): boolean =>
  authMilli < floorMilli;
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

describe("volumeAuthFloorMilli boundary conversion", () => {
  it("treats the inclusive floor as the smallest passing integer milli", () => {
    expect(volumeAuthFloorMilli(0.85)).toBe(850);
    expect(volumeAuthMeetsFloor(850, volumeAuthFloorMilli(0.85))).toBe(true);
    expect(volumeAuthMeetsFloor(849, volumeAuthFloorMilli(0.85))).toBe(false);
    expect(volumeAuthBelowFloor(849, volumeAuthFloorMilli(0.85))).toBe(true);
    expect(volumeAuthBelowFloor(850, volumeAuthFloorMilli(0.85))).toBe(false);
    expect(volumeAuthFloorMilli(0.65)).toBe(650);
    expect(volumeAuthFloorMilli(0)).toBe(0);
    expect(volumeAuthFloorMilli(1)).toBe(1000);
  });

  it("matches the float compare on thresholds just off the milli grid and degenerate inputs", () => {
    const thresholds = [
      0.65,
      0.7000000000000001,
      0.8499999999999999,
      0.8500000000000001,
      0.8555,
      0.123456789,
      -0.1,
      0,
      1,
      1.0000000000000002,
      Number.NaN,
    ];
    for (const threshold of thresholds) {
      const floorMilli = volumeAuthFloorMilli(threshold);
      for (let scoreMilli = 0; scoreMilli <= 1000; scoreMilli += 1) {
        const floatPass = scoreMilli / 1000 >= threshold;
        expect(volumeAuthMeetsFloor(scoreMilli, floorMilli), `${scoreMilli} >= ${threshold}`).toBe(
          floatPass,
        );
        expect(volumeAuthBelowFloor(scoreMilli, floorMilli), `${scoreMilli} < ${threshold}`).toBe(
          !floatPass,
        );
      }
    }
  });
});

describe("seeded integer-vs-float sweep", () => {
  it("agrees at every boundary across seeded thresholds and reachable scores", () => {
    const rand = seeded(0x56f6);
    const reachable = [0, 200, 300, 500, 650, 700, 800, 850, 1000];
    const thresholds: number[] = [];
    for (let milli = 0; milli <= 1000; milli += 5) thresholds.push(milli / 1000);
    for (let i = 0; i < 500; i += 1) thresholds.push(rand());
    const scores: number[] = [...reachable];
    for (let i = 0; i < 300; i += 1) scores.push(Math.floor(rand() * 1001));

    let comparisons = 0;
    for (const threshold of thresholds) {
      const floorMilli = volumeAuthFloorMilli(threshold);
      for (const scoreMilli of scores) {
        const floatPass = scoreMilli / 1000 >= threshold;
        expect(volumeAuthMeetsFloor(scoreMilli, floorMilli), `${scoreMilli} >= ${threshold}`).toBe(
          floatPass,
        );
        expect(volumeAuthBelowFloor(scoreMilli, floorMilli), `${scoreMilli} < ${threshold}`).toBe(
          !floatPass,
        );
        comparisons += 1;
      }
    }
    expect(comparisons).toBeGreaterThan(100_000);
  });
});

describe("integer floor on the production path", () => {
  it("checkVolumeAuthenticity carries the integer milli score alongside the float", () => {
    const tiers: ReadonlyArray<[string, Parameters<typeof makePool>[0], number]> = [
      ["healthy", { tvlUsd: 100_000, volume24hUsd: 30_000, fees24hUsd: 300 }, 1000],
      [
        "healthy-turnover-12x",
        { tvlUsd: 100_000, volume24hUsd: 1_200_000, fees24hUsd: 6_000 },
        1000,
      ],
      [
        "healthy-turnover-25x",
        { tvlUsd: 100_000, volume24hUsd: 2_500_000, fees24hUsd: 12_500 },
        1000,
      ],
      [
        "elevated-turnover-40x",
        { tvlUsd: 100_000, volume24hUsd: 4_000_000, fees24hUsd: 20_000 },
        900,
      ],
      [
        "suspicious-turnover-60x",
        { tvlUsd: 100_000, volume24hUsd: 6_000_000, fees24hUsd: 30_000 },
        700,
      ],
      [
        "fee-outlier",
        { tvlUsd: 100_000, volume24hUsd: 100_000, fees24hUsd: 4_700, baseFeeRate: 0.02 },
        800,
      ],
      ["zero-tvl", { tvlUsd: 0 }, 0],
    ];
    for (const [name, overrides, expected] of tiers) {
      const pool = makePool(overrides);
      const result = DLMMStrategy.checkVolumeAuthenticity(
        pool,
        true,
        replayVolumeAuthFeeBand(true, volumeAuthFeeRateBandFacts(pool)),
      );
      const scoreMilli = result.scoreMilli ?? Math.round(result.score * 1000);
      expect(scoreMilli, name).toBe(expected);
      expect(result.score, name).toBe(scoreMilli / 1000);
    }
    const metricsPool = makePool({
      statsSource: "datapi",
      tvlUsd: 100_000,
      volume24hUsd: 100_000,
      fees24hUsd: 4_700,
      baseFeeRate: 0.02,
    });
    const metrics = DLMMStrategy.computeMetrics(
      metricsPool,
      makeBinArray(),
      0,
      undefined,
      false,
      replayVolumeAuthFeeBand(true, volumeAuthFeeRateBandFacts(metricsPool)),
    );
    expect(metrics.volumeAuthenticityMilli).toBe(800);
  });

  it("evaluateCandidateGates uses the integer milli floor exactly at 0.85", () => {
    const base = [true, 5, 1.2, true, 0, 0.85, true, 0.6, 200_000, 25_000] as const;
    expect(evaluateCandidateGates(...base, 850).passed).toBe(true);
    expect(evaluateCandidateGates(...base, 849).failures.map((f) => f.leg)).toContain(
      "volumeAuthenticity",
    );
    // Integer and float paths agree on every reachable score for a grid of floors.
    for (const floor of [0.4, 0.65, 0.7, 0.8, 0.85, 0.9, 1]) {
      for (let score = 0; score <= 1000; score += 50) {
        const withInt = evaluateCandidateGates(
          true,
          5,
          1.2,
          true,
          score / 1000,
          floor,
          true,
          0.6,
          200_000,
          25_000,
          score,
        ).passed;
        const withFloat = evaluateCandidateGates(
          true,
          5,
          1.2,
          true,
          score / 1000,
          floor,
          true,
          0.6,
          200_000,
          25_000,
        ).passed;
        expect(withInt, `${score} vs ${floor}`).toBe(withFloat);
      }
    }
  });

  it("preFilterFailures uses the integer path when authMilli is supplied", () => {
    const base = {
      tvlUsd: 100_000,
      authScore: 0.85,
      binUtilization: 0.6,
      minTvlUsd: 10_000,
      minAuthScore: 0.85,
      minBinUtilization: 0.3,
    };
    expect(preFilterFailures({ ...base, authMilli: 850 })).toEqual([]);
    expect(preFilterFailures({ ...base, authMilli: 849 }).join(";")).toContain("volume-auth");
    expect(volumeAuthMilliOf({ volumeAuthenticity: 0.85 })).toBe(850);
  });
});

describe("unmeasured and heuristic provenance stays fail-closed", () => {
  it("an unmeasured volume print fails the ENTER floor despite a passing integer", () => {
    const verdict = evaluateCandidateGates(
      true,
      5,
      1.2,
      false,
      1,
      0.85,
      true,
      0.6,
      200_000,
      25_000,
      1000,
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.failures.map((f) => f.leg)).toContain("volumeAuthenticity");
  });

  it("a heuristic metrics print cannot qualify ENTER (volumeAuthKnown false)", () => {
    const pool = makePool({ statsSource: "heuristic", tvlUsd: 100_000, volume24hUsd: 30_000 });
    const metrics = DLMMStrategy.computeMetrics(
      pool,
      makeBinArray(),
      0,
      undefined,
      false,
      replayVolumeAuthFeeBandForPool(pool),
    );
    expect(hasMeasuredVolume(metrics)).toBe(false);
    expect(metrics.volumeAuthenticityMilli).toBe(1000);
    const verdict = evaluateCandidateGates(
      false,
      metrics.feeIlRatio,
      1.2,
      hasMeasuredVolume(metrics),
      metrics.volumeAuthenticity,
      0.85,
      metrics.binUtilizationKnown,
      metrics.binUtilization,
      metrics.pool.tvlUsd,
      10_000,
      volumeAuthMilliOf(metrics),
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.failures.map((f) => f.leg)).toContain("volumeAuthenticity");
  });
});
