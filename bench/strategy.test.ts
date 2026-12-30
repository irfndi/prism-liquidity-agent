import { replayVolumeAuthFeeBandForPool } from "../scripts/blood/oracle-replay-ops-market-guards.js";
import { describe, it, expect } from "vitest";
import {
  DLMMStrategy,
  evaluateCandidateGates,
  preFilterFailures,
  recommendStrategy,
  refreshConfigBackedThresholds,
  type LaneId,
  volumeAuthFeeRateBandFacts,
} from "../engine/strategy-service.js";
import { replayVolumeAuthFeeBand } from "../scripts/blood/oracle-replay-ops-market-guards.js";
import type { PoolState, BinArray } from "../engine/types.js";
import { hasMeasuredVolume } from "../engine/types.js";

function makePool(overrides: Partial<PoolState> = {}): PoolState {
  return {
    address: "TestPool111111111111111111111111111111111111",
    tokenX: "So11111111111111111111111111111111111111112",
    tokenY: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 60,
    activeBinId: 5000,
    binStep: 10,
    currentPrice: 150,
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeBinArray(activeBinId = 5000, halfWidth = 20): BinArray {
  const bins = Array.from({ length: halfWidth * 2 }, (_, i) => ({
    binId: activeBinId - halfWidth + i,
    price: 150 + (i - halfWidth) * 0.1,
    reserveX: BigInt(1_000_000),
    reserveY: BigInt(1_000_000),
    liquiditySupply: BigInt(1_000_000_000),
  }));
  return {
    lowerBinId: activeBinId - halfWidth,
    upperBinId: activeBinId + halfWidth,
    bins,
    activeBinId,
  };
}

const volumeAuthBand = (pool: PoolState, measured: boolean) =>
  replayVolumeAuthFeeBand(measured, volumeAuthFeeRateBandFacts(pool));

describe("DLMMStrategy", () => {
  describe("checkVolumeAuthenticity", () => {
    it("returns high score for normal volume", () => {
      const pool = makePool({ tvlUsd: 100_000, volume24hUsd: 30_000, fees24hUsd: 300 });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.score).toBeGreaterThanOrEqual(0.8);
      expect(result.flags).toHaveLength(0);
    });

    it("penalizes extreme volume/TVL ratio > 50x", () => {
      const pool = makePool({ tvlUsd: 10_000, volume24hUsd: 600_000, fees24hUsd: 3_000 });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.score).toBe(0.7);
      expect(result.score).toBeLessThan(0.85);
      expect(result.flags.some((f: string) => f.includes("suspicious"))).toBe(true);
    });

    it("returns 0 for zero TVL pool", () => {
      const pool = makePool({ tvlUsd: 0 });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.score).toBe(0);
    });

    it("flags low-tvl high-volume wash pattern", () => {
      const pool = makePool({ tvlUsd: 2_000, volume24hUsd: 500_000, fees24hUsd: 100 });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.score).toBeLessThan(0.3);
      expect(result.flags.some((f: string) => f.includes("wash"))).toBe(true);
    });

    it("flags outlier fee rate (too low)", () => {
      const pool = makePool({ volume24hUsd: 100_000, fees24hUsd: 5 });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.flags.some((f: string) => f.includes("outlier"))).toBe(true);
    });

    it("flags outlier fee rate (too high)", () => {
      const pool = makePool({ volume24hUsd: 100_000, fees24hUsd: 5_000 });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.flags.some((f: string) => f.includes("outlier"))).toBe(true);
    });

    it("respects configured base+dynamic fee ceiling for high-fee binStep-100 pools (SOLC/SOL live case)", () => {
      const pool = makePool({
        tvlUsd: 53_470.687,
        volume24hUsd: 67_045.854,
        fees24hUsd: 2_136.529,
        binStep: 100,
        baseFeeRate: 0.02,
        dynamicFeePct: 1.6875,
      });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.score).toBe(1);
      expect(result.flags).toEqual([]);
      expect(
        evaluateCandidateGates(
          true,
          15.16,
          1.2,
          true,
          result.score,
          0.8,
          true,
          1,
          53_470.687,
          20_000,
        ).passed,
      ).toBe(true);
    });

    it("falls back to baseFeePct when baseFeeRate is absent", () => {
      const pool = makePool({
        tvlUsd: 100_000,
        volume24hUsd: 100_000,
        fees24hUsd: 2_263,
        baseFeePct: 2.5,
        dynamicFeePct: 1.6875,
      });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.score).toBe(1);
      expect(result.flags).toEqual([]);
    });

    it("still penalizes a measured fee rate above the configured ceiling", () => {
      const pool = makePool({
        tvlUsd: 100_000,
        volume24hUsd: 100_000,
        fees24hUsd: 4_700,
        baseFeeRate: 0.02,
        dynamicFeePct: 1.6875,
      });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.score).toBe(0.8);
      expect(result.flags.some((f: string) => f.includes("outlier"))).toBe(true);
    });

    it("uses max(2%, baseFeeRate + 1pp) ceiling when dynamicFeePct is absent", () => {
      const within = makePool({
        tvlUsd: 100_000,
        volume24hUsd: 100_000,
        fees24hUsd: 2_500,
        baseFeeRate: 0.02,
      });
      expect(
        DLMMStrategy.checkVolumeAuthenticity(within, true, volumeAuthBand(within, true)),
      ).toEqual({
        score: 1,
        scoreMilli: 1000,
        flags: [],
      });

      const above = makePool({
        tvlUsd: 100_000,
        volume24hUsd: 100_000,
        fees24hUsd: 3_100,
        baseFeeRate: 0.02,
      });
      const result = DLMMStrategy.checkVolumeAuthenticity(above, true, volumeAuthBand(above, true));
      expect(result.score).toBe(0.8);
      expect(result.flags.some((f: string) => f.includes("outlier"))).toBe(true);
    });

    it("keeps healthy DLMM turnover 5x–30x at 1.0 (12x and 25x pass the 0.85 gate)", () => {
      for (const volume24hUsd of [1_200_000, 2_500_000]) {
        const pool = makePool({ tvlUsd: 100_000, volume24hUsd, fees24hUsd: volume24hUsd * 0.005 });
        const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
        expect(result.score).toBe(1);
        expect(result.flags).toEqual([]);
        expect(
          evaluateCandidateGates(
            true,
            2.5,
            1.2,
            true,
            result.score,
            0.85,
            true,
            0.6,
            200_000,
            25_000,
          ).passed,
        ).toBe(true);
      }
    });

    it("penalizes 30x–50x turnover to 0.90 (still passes 0.85 unless compounded)", () => {
      const clean = makePool({ tvlUsd: 100_000, volume24hUsd: 4_000_000, fees24hUsd: 20_000 });
      const cleanResult = DLMMStrategy.checkVolumeAuthenticity(
        clean,
        true,
        volumeAuthBand(clean, true),
      );
      expect(cleanResult.score).toBe(0.9);
      expect(cleanResult.flags.some((f: string) => f.includes("elevated"))).toBe(true);

      const compounded = makePool({
        tvlUsd: 100_000,
        volume24hUsd: 4_000_000,
        fees24hUsd: 200_000,
      });
      const compoundedResult = DLMMStrategy.checkVolumeAuthenticity(
        compounded,
        true,
        volumeAuthBand(compounded, true),
      );
      expect(compoundedResult.score).toBe(0.7);
      expect(
        evaluateCandidateGates(
          true,
          2.5,
          1.2,
          true,
          compoundedResult.score,
          0.85,
          true,
          0.6,
          200_000,
          25_000,
        ).passed,
      ).toBe(false);
    });

    it("penalizes > 50x turnover to 0.70 and fails the 0.85 gate", () => {
      const pool = makePool({ tvlUsd: 100_000, volume24hUsd: 6_000_000, fees24hUsd: 30_000 });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.score).toBe(0.7);
      expect(result.flags.some((f: string) => f.includes("suspicious"))).toBe(true);
      expect(
        evaluateCandidateGates(true, 2.5, 1.2, true, result.score, 0.85, true, 0.6, 200_000, 25_000)
          .passed,
      ).toBe(false);
    });

    it("returns exact tier values so an inclusive floor at 0.70 admits a 0.70 print", () => {
      // vol/tvl = 40x (elevated, -0.10) and fee rate 5% (outlier, -0.20) →
      // the 0.70 tier. Integer milli accumulation keeps the score exact so an
      // inclusive `>= 0.70` ENTER floor admits it.
      const pool = makePool({ tvlUsd: 100_000, volume24hUsd: 4_000_000, fees24hUsd: 200_000 });
      const result = DLMMStrategy.checkVolumeAuthenticity(pool, true, volumeAuthBand(pool, true));
      expect(result.score).toBe(0.7);
      expect(
        evaluateCandidateGates(true, 10, 1.2, true, result.score, 0.7, true, 0.9, 100_000, 20_000)
          .passed,
      ).toBe(true);
    });

    it("uses the launch/runner lane TVL floor for launch candidates while normal keeps 2x", () => {
      const base = [true, 2.5, 1.2, true, 0.9, 0.85, true, 0.6, 25_000, 50_000] as const;
      // Normal lane: $25k <= 2 × $50k candidate floor → rejected.
      const normal = evaluateCandidateGates(...base);
      expect(normal.passed).toBe(false);
      expect(normal.failures.map((f) => f.leg)).toEqual(["tvlUsd"]);
      expect(normal.failures[0]?.required).toBe(100_000);
      // Launch/runner lane: $25k > $5k lane floor → clears the candidate TVL leg.
      const launch = evaluateCandidateGates(
        ...base,
        undefined,
        undefined,
        undefined,
        undefined,
        5_000,
      );
      expect(launch.passed).toBe(true);
      expect(launch.failures).toEqual([]);
    });
  });

  // Round-3 principle: modeled fees must never influence any decision. The
  // fee-rate-band component of volume authenticity consumes fees24hUsd, which
  // under gecko is the generic binStep model (0.0025 + binStep/1e4) × real
  // volume. For binStep > 175 that model exceeds the 2% upper band (binStep 200
  // → 2.25%), so it would subtract the 0.2 penalty from REAL volume authenticity
  // and falsely fail the strict volumeAuth > 0.8 ENTER gate / fire a volume-auth
  // EXIT. The component must be skipped when fees are unmeasured (feesMeasured
  // === pool.statsSource === "datapi"); the real vol/tvl component stays.
  describe("checkVolumeAuthenticity modeled-fee exclusion (round-3)", () => {
    // binStep 200 → modeled gecko fee rate 0.0025 + 200/1e4 = 0.0225 (2.25%),
    // above the 2% band. Real, healthy volume/TVL (vol/tvl 0.2x, tvl $5M) so the
    // vol/tvl and low-tvl-wash components contribute nothing.
    const geckoHighBinStep = makePool({
      tvlUsd: 5_000_000,
      volume24hUsd: 1_000_000,
      fees24hUsd: 1_000_000 * 0.0225,
      binStep: 200,
    });

    it("(a) skips the fee-rate penalty for unmeasured (gecko) fees → penalty-free score passes volumeAuth > 0.8", () => {
      const result = DLMMStrategy.checkVolumeAuthenticity(
        geckoHighBinStep,
        false,
        volumeAuthBand(geckoHighBinStep, false),
      );
      expect(result.score).toBe(1);
      expect(result.flags.some((f: string) => f.includes("outlier"))).toBe(false);
    });

    it("(b) keeps the fee-rate penalty active for measured (datapi) fees at the same rate", () => {
      const result = DLMMStrategy.checkVolumeAuthenticity(
        geckoHighBinStep,
        true,
        volumeAuthBand(geckoHighBinStep, true),
      );
      expect(result.score).toBe(0.8);
      expect(result.flags.some((f: string) => f.includes("outlier"))).toBe(true);
    });

    it("(d) gecko computeMetrics reports penalty-free, known authenticity → no volume-auth EXIT artifact", () => {
      const geckoPool = makePool({
        tvlUsd: 5_000_000,
        volume24hUsd: 1_000_000,
        fees24hUsd: 1_000_000 * 0.0225,
        binStep: 200,
        statsSource: "geckoterminal",
      });
      const binArray = makeBinArray();
      const metrics = DLMMStrategy.computeMetrics(
        geckoPool,
        binArray,
        0,
        undefined,
        false,
        replayVolumeAuthFeeBandForPool(geckoPool),
      );

      // Penalty-free real volume/TVL authenticity, still a measured source.
      expect(metrics.volumeAuthenticity).toBe(1);
      expect(hasMeasuredVolume(metrics)).toBe(true);
      // The modeled artifact (0.8) is gone: an evolved EXIT threshold above 0.8
      // can no longer fire, and the strict > 0.8 ENTER gate passes.
    });

    it("(d) datapi computeMetrics with the same measured rate still penalizes to 0.8", () => {
      const datapiPool = makePool({
        tvlUsd: 5_000_000,
        volume24hUsd: 1_000_000,
        fees24hUsd: 1_000_000 * 0.0225,
        binStep: 200,
        statsSource: "datapi",
      });
      const binArray = makeBinArray();
      const metrics = DLMMStrategy.computeMetrics(
        datapiPool,
        binArray,
        0,
        undefined,
        false,
        replayVolumeAuthFeeBandForPool(datapiPool),
      );
      expect(metrics.volumeAuthenticity).toBe(0.8);
      expect(hasMeasuredVolume(metrics)).toBe(true);
    });
  });

  describe("passesPreFilter", () => {
    it("returns true for valid pool", () => {
      const pool = makePool({ tvlUsd: 100_000 });
      expect(DLMMStrategy.passesPreFilter(pool, 0.8, 0.5, 0, 0, 0)).toBe(true);
    });

    it("returns false for zero TVL", () => {
      const pool = makePool({ tvlUsd: 0 });
      expect(DLMMStrategy.passesPreFilter(pool, 0.8, 0.5, 0, 0, 0)).toBe(false);
    });

    it("returns false for negative auth score", () => {
      const pool = makePool({ tvlUsd: 100_000 });
      expect(DLMMStrategy.passesPreFilter(pool, -0.1, 0.5, 0, 0, 0)).toBe(false);
    });

    it("returns false for negative bin utilization", () => {
      const pool = makePool({ tvlUsd: 100_000 });
      expect(DLMMStrategy.passesPreFilter(pool, 0.8, -0.1, 0, 0, 0)).toBe(false);
    });

    it("respects threshold parameters", () => {
      const pool = makePool({ tvlUsd: 100_000 });
      expect(DLMMStrategy.passesPreFilter(pool, 0.8, 0.5, 200_000, 0.7, 0.3)).toBe(false);
      expect(DLMMStrategy.passesPreFilter(pool, 0.6, 0.2, 50_000, 0.5, 0.1)).toBe(true);
    });
  });

  describe("preFilterFailures", () => {
    const base = {
      tvlUsd: 100_000,
      authScore: 0.8,
      binUtilization: 0.5,
      minTvlUsd: 10_000,
      minAuthScore: 0.55,
      minBinUtilization: 0.3,
    };

    it("names every failing condition, not just the first", () => {
      expect(
        preFilterFailures({ ...base, tvlUsd: 1_000, authScore: 0.2, binUtilization: 0.1 }),
      ).toEqual([
        `tvl-usd 1000.00 < min ${base.minTvlUsd}`,
        `volume-auth 0.200 < min ${base.minAuthScore}`,
        `bin-utilization 0.100 < min ${base.minBinUtilization}`,
      ]);
    });

    it("is empty when the pool passes, so it can never disagree with the gate", () => {
      expect(preFilterFailures(base)).toEqual([]);
      expect(DLMMStrategy.passesPreFilter(makePool(), 0.8, 0.5, 10_000, 0.55, 0.3)).toBe(true);
    });

    it("reports an unmeasurable TVL distinctly from a below-threshold one", () => {
      expect(preFilterFailures({ ...base, tvlUsd: 0 })).toEqual(["tvl-usd 0 is not measurable"]);
    });

    it("skips unknown metrics (they neither pass nor fail the gate)", () => {
      expect(
        preFilterFailures({
          ...base,
          authScore: 0,
          binUtilization: 0,
          authKnown: false,
          binUtilizationKnown: false,
        }),
      ).toEqual([]);
    });
  });

  describe("computeBinUtilization", () => {
    it("returns 1.0 when all bins have liquidity", () => {
      const binArray = makeBinArray();
      const utilization = DLMMStrategy.computeBinUtilization(binArray);
      expect(utilization).toBe(1.0);
    });

    it("returns 0 for empty bin array", () => {
      const binArray: BinArray = {
        lowerBinId: 5000,
        upperBinId: 5040,
        bins: [],
        activeBinId: 5020,
      };
      expect(DLMMStrategy.computeBinUtilization(binArray)).toBe(0);
    });

    it("correctly calculates partial utilization", () => {
      const binArray = makeBinArray();
      binArray.bins.slice(20).forEach((b) => {
        b.reserveX = 0n;
        b.reserveY = 0n;
        b.liquiditySupply = 0n;
      });
      const util = DLMMStrategy.computeBinUtilization(binArray);
      expect(util).toBe(0.5);
    });

    it("counts a bin stocked by reserves alone (zero liquidity supply)", () => {
      const binArray = makeBinArray();
      binArray.bins.slice(20).forEach((b) => {
        b.liquiditySupply = 0n;
      });
      // Reserves still positive on every bin -> stocked predicate holds.
      expect(DLMMStrategy.computeBinUtilization(binArray)).toBe(1);
    });

    it("matches the stocked-bin OR predicate across seeded random bin arrays", () => {
      let state = 0x2f6e2b1;
      const next = (): number => {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        return state;
      };
      for (let trial = 0; trial < 25; trial++) {
        const bins = Array.from({ length: 1 + (next() % 40) }, (_, i) => ({
          binId: 5000 + i,
          price: 150,
          reserveX: BigInt(next() % 3),
          reserveY: BigInt(next() % 3),
          liquiditySupply: BigInt(next() % 3),
        }));
        const binArray: BinArray = {
          lowerBinId: 5000,
          upperBinId: 5000 + bins.length,
          bins,
          activeBinId: 5000,
        };
        const expected =
          bins.filter((b) => b.reserveX > 0n || b.reserveY > 0n || b.liquiditySupply > 0n).length /
          bins.length;
        expect(DLMMStrategy.computeBinUtilization(binArray)).toBe(expected);
        // Second call hits the memoized scan and must agree exactly.
        expect(DLMMStrategy.computeBinUtilization(binArray)).toBe(expected);
      }
    });
  });

  describe("bin-stats memoization guards", () => {
    it("recomputes when the bins array is replaced on the same BinArray", () => {
      const binArray = makeBinArray();
      expect(DLMMStrategy.computeBinUtilization(binArray)).toBe(1);
      binArray.bins = binArray.bins.map((b, i) =>
        i >= 20 ? { ...b, reserveX: 0n, reserveY: 0n, liquiditySupply: 0n } : b,
      );
      expect(DLMMStrategy.computeBinUtilization(binArray)).toBe(0.5);
    });

    it("recomputes when activeBinId moves on the same bins", () => {
      // Low fees keep feeIlRatio below its 20 cap so the concentration
      // change is visible in the ratio itself.
      const pool = makePool({ fees24hUsd: 10 });
      const binArray = makeBinArray(5000);
      const before = DLMMStrategy.computeMetrics(
        pool,
        binArray,
        0,
        undefined,
        false,
        replayVolumeAuthFeeBandForPool(pool),
      );
      binArray.activeBinId = 5019;
      const after = DLMMStrategy.computeMetrics(
        pool,
        binArray,
        0,
        undefined,
        false,
        replayVolumeAuthFeeBandForPool(pool),
      );
      const freshTwin: BinArray = { ...makeBinArray(5000), bins: binArray.bins, activeBinId: 5019 };
      const fresh = DLMMStrategy.computeMetrics(
        pool,
        freshTwin,
        0,
        undefined,
        false,
        replayVolumeAuthFeeBandForPool(pool),
      );
      expect(after.feeIlRatio).toBe(fresh.feeIlRatio);
      expect(after.feeIlRatio).not.toBe(before.feeIlRatio);
    });

    it("recomputes when reservesKnown flips to false on the same BinArray", () => {
      const pool = makePool();
      const binArray = makeBinArray();
      expect(DLMMStrategy.computeBinUtilization(binArray)).toBe(1);
      binArray.reservesKnown = false;
      expect(DLMMStrategy.computeBinUtilization(binArray)).toBe(0);
      const metrics = DLMMStrategy.computeMetrics(
        pool,
        binArray,
        0,
        undefined,
        false,
        replayVolumeAuthFeeBandForPool(pool),
      );
      expect(metrics.binUtilization).toBe(0);
      expect(metrics.binUtilizationKnown).toBe(false);
    });

    it("repeated metrics on the same BinArray are identical to a fresh twin", () => {
      const pool = makePool();
      const binArray = makeBinArray(5000);
      const first = DLMMStrategy.computeMetrics(
        pool,
        binArray,
        0,
        undefined,
        false,
        replayVolumeAuthFeeBandForPool(pool),
      );
      const second = DLMMStrategy.computeMetrics(
        pool,
        binArray,
        0,
        undefined,
        false,
        replayVolumeAuthFeeBandForPool(pool),
      );
      const fresh = DLMMStrategy.computeMetrics(
        pool,
        makeBinArray(5000),
        0,
        undefined,
        false,
        replayVolumeAuthFeeBandForPool(pool),
      );
      expect(second).toEqual(first);
      expect(first.feeIlRatio).toBe(fresh.feeIlRatio);
      expect(first.binUtilization).toBe(fresh.binUtilization);
    });
  });

  describe("computeFeeIlRatio", () => {
    it("returns high ratio when fees significantly exceed IL", () => {
      const pool = makePool({ fees24hUsd: 1000 });
      const binArray = makeBinArray(5000);
      const ratio = DLMMStrategy.computeFeeIlRatio(pool, binArray);
      expect(ratio).toBeGreaterThan(1.0);
    });
  });

  describe("recommendBinRange", () => {
    it("uses wider range for low bin step", () => {
      const narrow = DLMMStrategy.recommendBinRange(5000, 5);
      const wide = DLMMStrategy.recommendBinRange(5000, 50);
      const narrowWidth = narrow.upperBinId - narrow.lowerBinId;
      const wideWidth = wide.upperBinId - wide.lowerBinId;
      expect(narrowWidth).toBeGreaterThan(wideWidth);
    });

    it("centers range on active bin", () => {
      const range = DLMMStrategy.recommendBinRange(5000, 10);
      const center = (range.lowerBinId + range.upperBinId) / 2;
      expect(center).toBe(5000);
    });
  });

  describe("recommendStrategy (ENTRY_STRATEGY_TYPE=auto regime pick)", () => {
    it("picks curve for a calm, mean-reverting pool (low vol, no trend)", async () => {
      expect(
        await recommendStrategy({ volatilityStddev: 1, highVolThreshold: 5, netDriftBins: 0 }),
      ).toBe("curve");
    });

    it("picks spot for a high-volatility pool without a dominant trend", async () => {
      expect(
        await recommendStrategy({ volatilityStddev: 6, highVolThreshold: 5, netDriftBins: 2 }),
      ).toBe("spot");
    });

    it("picks bidask when the trend dominates the noise", async () => {
      expect(
        await recommendStrategy({ volatilityStddev: 1, highVolThreshold: 5, netDriftBins: 5 }),
      ).toBe("bidask");
    });

    it("lets a dominant trend override the high-vol spot pick", async () => {
      // |drift| = 14 >= max(3, 2 × 6) → trend dominates even though vol is high.
      expect(
        await recommendStrategy({ volatilityStddev: 6, highVolThreshold: 5, netDriftBins: -14 }),
      ).toBe("bidask");
    });

    it("picks curve when no regime signal exists yet (fresh bin history)", async () => {
      expect(
        await recommendStrategy({ volatilityStddev: 0, highVolThreshold: 5, netDriftBins: 0 }),
      ).toBe("curve");
    });

    it("requires at least 3 bins of drift for a trend even in dead-calm pools", async () => {
      expect(
        await recommendStrategy({ volatilityStddev: 0, highVolThreshold: 5, netDriftBins: 2 }),
      ).toBe("curve");
    });

    it("picks bidask at ATH proximity even without a dominant trend (AMA ATH play)", async () => {
      expect(
        await recommendStrategy({
          volatilityStddev: 1,
          highVolThreshold: 5,
          netDriftBins: 0,
          athProximity: 0.97,
        }),
      ).toBe("bidask");
    });

    it("does not flip to bidask below the ATH threshold or on unknown ATH", async () => {
      expect(
        await recommendStrategy({
          volatilityStddev: 1,
          highVolThreshold: 5,
          netDriftBins: 0,
          athProximity: 0.8,
        }),
      ).toBe("curve");
      expect(
        await recommendStrategy({
          volatilityStddev: 1,
          highVolThreshold: 5,
          netDriftBins: 0,
          athProximity: null,
        }),
      ).toBe("curve");
    });

    it("honors a custom ATH threshold", async () => {
      expect(
        await recommendStrategy({
          volatilityStddev: 1,
          highVolThreshold: 5,
          netDriftBins: 0,
          athProximity: 0.9,
          athBidaskThreshold: 0.88,
        }),
      ).toBe("bidask");
    });

    it("picks spot at support in a calm regime (AMA support spot)", async () => {
      expect(
        await recommendStrategy({
          volatilityStddev: 1,
          highVolThreshold: 5,
          netDriftBins: 0,
          atSupport: true,
        }),
      ).toBe("spot");
    });

    it("keeps the legacy curve pick when atSupport is false/undefined", async () => {
      expect(
        await recommendStrategy({
          volatilityStddev: 1,
          highVolThreshold: 5,
          netDriftBins: 0,
          atSupport: false,
        }),
      ).toBe("curve");
    });

    // Direction audit (2026-12 competitor-forensics segmentation review): the
    // trend rule is deliberately direction-agnostic — Math.abs(drift) — for
    // CENTRED entries, because BidAsk weights both range edges (a trending
    // pool fills one edge and earns on the traverse either way). Below-market
    // dip entries do not rely on this pick: they force single-sided X with an
    // explicit below-active range, so no direction bug exists to fix here;
    // these pins keep the symmetry intentional rather than accidental.
    it("is direction-symmetric: equal up/down dominant trends both pick bidask", async () => {
      const at = async (netDriftBins: number) =>
        recommendStrategy({ volatilityStddev: 1, highVolThreshold: 5, netDriftBins });
      expect(await at(5)).toBe("bidask");
      expect(await at(-5)).toBe("bidask");
      expect(await at(3)).toBe("bidask");
      expect(await at(-3)).toBe("bidask");
    });

    it("is direction-symmetric below the trend threshold", async () => {
      const at = async (netDriftBins: number) =>
        recommendStrategy({ volatilityStddev: 6, highVolThreshold: 5, netDriftBins });
      expect(await at(11)).toBe("spot");
      expect(await at(-11)).toBe("spot");
      expect(await at(12)).toBe("bidask");
      expect(await at(-12)).toBe("bidask");
    });
  });

  describe("refreshConfigBackedThresholds (hot reload)", () => {
    const CONFIG = { minFeeIlRatio: 1.2, volumeAuthThreshold: 0.9, minBinUtilization: 0.05 };
    const NEXT = { minFeeIlRatio: 1.5, volumeAuthThreshold: 0.85, minBinUtilization: 0.1 };
    const lanes = (value: typeof CONFIG) => ({
      normal: value,
      launch: value,
      "fallen-angel": value,
      "hot-window": value,
    });

    it("rebases every config-backed threshold to the reloaded value", async () => {
      const refreshed = refreshConfigBackedThresholds(
        { global: CONFIG, lanes: lanes(CONFIG) },
        { globalEvolved: false, evolvedLanes: new Set<LaneId>() },
        NEXT,
      );
      expect(refreshed.global).toEqual(NEXT);
      expect(refreshed.lanes).toEqual(lanes(NEXT));
    });

    it("preserves independently evolved globals and lanes", async () => {
      const evolvedGlobal = {
        minFeeIlRatio: 2.1,
        volumeAuthThreshold: 0.72,
        minBinUtilization: 0.3,
      };
      const evolvedLaunch = {
        minFeeIlRatio: 1.8,
        volumeAuthThreshold: 0.8,
        minBinUtilization: 0.2,
      };
      const refreshed = refreshConfigBackedThresholds(
        {
          global: evolvedGlobal,
          lanes: { ...lanes(CONFIG), launch: evolvedLaunch },
        },
        { globalEvolved: true, evolvedLanes: new Set<LaneId>(["launch"]) },
        NEXT,
      );
      expect(refreshed.global).toEqual(evolvedGlobal);
      expect(refreshed.lanes.launch).toEqual(evolvedLaunch);
      // Lanes without provenance still take the reloaded config.
      expect(refreshed.lanes.normal).toEqual(NEXT);
      expect(refreshed.lanes["fallen-angel"]).toEqual(NEXT);
      expect(refreshed.lanes["hot-window"]).toEqual(NEXT);
    });

    it("is a no-op when nothing is config-backed", async () => {
      const evolved = { minFeeIlRatio: 2.1, volumeAuthThreshold: 0.72, minBinUtilization: 0.3 };
      const all = new Set<LaneId>(["normal", "launch", "fallen-angel", "hot-window"]);
      const refreshed = refreshConfigBackedThresholds(
        { global: evolved, lanes: lanes(CONFIG) },
        { globalEvolved: true, evolvedLanes: all },
        NEXT,
      );
      expect(refreshed.global).toEqual(evolved);
      expect(refreshed.lanes).toEqual(lanes(CONFIG));
    });
  });
});
