/**
 * Equivalence tests for the integer-exact fee/IL decision kernel
 * (`engine/fee-il-exact.ts`, money-float audit F1).
 *
 * The float path (`DLMMStrategy.computeFeeIlRatio` + `feeIlExitFires` +
 * `evaluateCandidateGates`) stays the production oracle. These tests pin the
 * fixed-point kernel to that oracle over a seeded sweep, at the three decision
 * boundaries (0.5 EXIT floor, `minFeeIlRatio`, ×1.5 candidate requirement), on
 * the unmeasured-fee exclusion path, and on the no-drift bin-step fallback.
 */
import { describe, it, expect } from "vitest";
import { DLMMStrategy, evaluateCandidateGates } from "../engine/strategy-service.js";
import { computeConcentrationMultiplier, estimateDailyIlUsd } from "../engine/strategy-service.js";
import { feeIlExitFires } from "../engine/fee-il-exit.js";
import {
  feeIlExactCandidateFeeLegPasses,
  feeIlExactCompare,
  feeIlExactConcentrationPpb,
  feeIlExactDailyIlFemto,
  feeIlExactEnterBlocked,
  feeIlExactExitFires,
  feeIlExactQuantize,
  type FeeIlExactInput,
} from "../engine/fee-il-exact.js";
import type { BinArray, PoolState } from "../engine/types.js";
import { hasMeasuredFees } from "../engine/types.js";

const PPT = 1_000_000_000_000n;
const FLOOR_0_5 = 500_000_000n;

function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Scenario {
  readonly pool: PoolState;
  readonly binArray: BinArray;
  readonly drift: { previousPrice: number; previousTimestamp: number } | undefined;
}

function makeScenario(rnd: () => number, hasDrift: boolean): Scenario {
  const u = (lo: number, hi: number) => lo + (hi - lo) * rnd();
  const tvlUsd = Math.exp(u(Math.log(1_000), Math.log(5_000_000)));
  const prevPrice = Math.exp(u(Math.log(1e-4), Math.log(200)));
  const price = prevPrice * (1 + u(-0.25, 0.25));
  const elapsedMs = Math.round(u(30_000, 4 * 3_600_000));
  const activeBinId = Math.round(u(50, 150));
  const bins = Array.from({ length: Math.round(u(1, 80)) }, () => ({
    binId: activeBinId + Math.round(u(-25, 25)),
    price,
    reserveX: 1n,
    reserveY: 1n,
    liquiditySupply: BigInt(Math.round(Math.exp(u(0, 15)))),
  }));
  const binStep = Math.round(u(1, 200));
  const timestamp = 1_800_000_000_000;
  const binArray: BinArray = {
    lowerBinId: activeBinId - 25,
    upperBinId: activeBinId + 25,
    bins,
    activeBinId,
    binStep,
    reservesKnown: true,
  };
  const pool: PoolState = {
    address: "pool",
    tokenX: "x",
    tokenY: "y",
    tokenXSymbol: "X",
    tokenYSymbol: "Y",
    tvlUsd,
    volume24hUsd: 0,
    fees24hUsd: 0,
    apr: 0,
    activeBinId,
    binStep,
    currentPrice: price,
    timestamp,
    statsSource: "datapi",
  };
  const drift = hasDrift
    ? { previousPrice: prevPrice, previousTimestamp: timestamp - elapsedMs }
    : undefined;
  // Choose fees from the estimated IL USD so the ratio spans 0.05..40.
  const ilUsd = estimateDailyIlUsd(pool, binArray, drift);
  const target = Math.exp(u(Math.log(0.05), Math.log(40)));
  pool.fees24hUsd = ilUsd * target;
  return { pool, binArray, drift };
}

function exactInputFor(
  pool: PoolState,
  binArray: BinArray,
  drift: { previousPrice: number; previousTimestamp: number } | undefined,
): FeeIlExactInput {
  const hasDrift =
    drift !== undefined &&
    drift.previousPrice > 0 &&
    pool.timestamp > drift.previousTimestamp &&
    pool.currentPrice > 0;
  const concentration = computeConcentrationMultiplier(binArray);
  return feeIlExactQuantize({
    fees24hUsd: pool.fees24hUsd,
    tvlUsd: pool.tvlUsd,
    priceRatio: hasDrift ? pool.currentPrice / drift.previousPrice : 1,
    elapsedMs: hasDrift ? pool.timestamp - drift.previousTimestamp : 0,
    concentration,
    hasDrift,
    binStep: binArray.binStep ?? pool.binStep ?? 10,
  });
}

function floatEnterBlocked(
  ratio: number,
  ilProtectionEnabled: boolean,
  feesMeasured: boolean,
  minFeeIlRatio: number,
): boolean {
  return ilProtectionEnabled && feesMeasured && ratio < minFeeIlRatio;
}

function floatCandidateFeeLegPasses(
  ratio: number,
  feesMeasured: boolean,
  minFeeIlRatio: number,
): boolean {
  const verdict = evaluateCandidateGates(
    feesMeasured,
    ratio,
    minFeeIlRatio,
    true,
    1,
    0,
    true,
    1,
    1e9,
    1,
  );
  return !verdict.failures.some((f) => f.leg === "feeIlRatio");
}

describe("fee/IL integer-exact kernel — equivalence with the float oracle", () => {
  it("seeded sweep: EXIT / ENTER floor / candidate decisions match", () => {
    const rnd = mulberry32(20261224);
    const minima = [0.3, 0.5, 0.8, 1.2, 1.5, 2.0, 3.0];
    const flags = [true, false];
    let compared = 0;
    for (let i = 0; i < 1500; i++) {
      const scenario = makeScenario(rnd, i % 5 !== 0);
      const { pool, binArray, drift } = scenario;
      const ratio = DLMMStrategy.computeFeeIlRatio(pool, binArray, drift);
      const exact = exactInputFor(pool, binArray, drift);
      const minFeeIlRatio = minima[i % minima.length]!;
      const minPpb = BigInt(Math.round(minFeeIlRatio * 1e9));
      const candidatePpb = BigInt(Math.round(minFeeIlRatio * 1.5 * 1e9));
      for (const feesMeasured of flags) {
        for (const mature of flags) {
          for (const binKnown of flags) {
            const floatExit = feeIlExitFires({
              feeIlRatio: ratio,
              feesMeasured,
              mature,
              binUtilizationKnown: binKnown,
            });
            const exactExit = feeIlExactExitFires(exact, {
              feesMeasured,
              mature,
              binUtilizationKnown: binKnown,
            });
            expect(
              exactExit,
              `exit feesMeasured=${feesMeasured} mature=${mature} bins=${binKnown}`,
            ).toBe(floatExit);
            compared += 1;
          }
        }
        for (const enabled of flags) {
          expect(
            feeIlExactEnterBlocked(exact, enabled, feesMeasured, minPpb),
            `enter enabled=${enabled} feesMeasured=${feesMeasured}`,
          ).toBe(floatEnterBlocked(ratio, enabled, feesMeasured, minFeeIlRatio));
          compared += 1;
        }
        expect(
          feeIlExactCandidateFeeLegPasses(exact, feesMeasured, candidatePpb),
          `candidate feesMeasured=${feesMeasured}`,
        ).toBe(floatCandidateFeeLegPasses(ratio, feesMeasured, minFeeIlRatio));
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(20_000);
  });

  it("unmeasured fees never vote in either direction (Lean modeled_never_forces_exit)", () => {
    const rnd = mulberry32(7);
    for (let i = 0; i < 200; i++) {
      const { pool, binArray, drift } = makeScenario(rnd, true);
      const exact = exactInputFor(pool, binArray, drift);
      // Force a ratio that would otherwise fire every gate.
      const lowFeeInput = { ...exact, feesNano: 1n };
      expect(
        feeIlExactExitFires(lowFeeInput, {
          feesMeasured: false,
          mature: true,
          binUtilizationKnown: true,
        }),
      ).toBe(false);
      expect(feeIlExactEnterBlocked(lowFeeInput, true, false, 3_000_000_000n)).toBe(false);
      expect(feeIlExactCandidateFeeLegPasses(lowFeeInput, false, 4_500_000_000n)).toBe(true);
    }
  });

  it("bin-known veto: unknown bins keep the exit quiet whatever the ratio says", () => {
    const input: FeeIlExactInput = {
      feesNano: 1n,
      tvlNano: 1_000_000_000_000n,
      ratioPpt: 1_020_000_000_000n,
      elapsedMs: 600_000n,
      concPpb: 5_000_000_000n,
      hasDrift: true,
      binStep: 10n,
    };
    for (const feesMeasured of [true, false]) {
      for (const mature of [true, false]) {
        expect(
          feeIlExactExitFires(input, {
            feesMeasured,
            mature,
            binUtilizationKnown: false,
          }),
        ).toBe(false);
      }
    }
    expect(
      feeIlExactExitFires(input, {
        feesMeasured: true,
        mature: true,
        binUtilizationKnown: true,
      }),
    ).toBe(true);
  });

  it("exclusive boundaries at 0.5 / minFeeIlRatio / ×1.5", () => {
    // Build a scenario and solve for the exact fee level where the model ratio
    // equals the threshold; equality must fail every strict gate.
    const input: FeeIlExactInput = {
      feesNano: 0n,
      tvlNano: 1_000_000_000_000n,
      ratioPpt: 1_020_000_000_000n, // +2% drift
      elapsedMs: 600_000n,
      concPpb: 4_000_000_000n,
      hasDrift: true,
      binStep: 10n,
    };
    const daily = feeIlExactDailyIlFemto(input);
    expect(daily).toBeGreaterThan(0n);
    for (const [thresholdPpb, kind] of [
      [FLOOR_0_5, "exit"],
      [1_200_000_000n, "enter"],
      [1_800_000_000n, "candidate"],
    ] as const) {
      const thresholdScaled = (thresholdPpb * daily) / PPT;
      const feeTvlScaled = thresholdScaled;
      // feeTvlScaled = floor(feesNano * 1e12 / tvlNano)
      const feesNano =
        (feeTvlScaled * input.tvlNano + 1_000_000_000_000n - 1n) / 1_000_000_000_000n;
      const at = { ...input, feesNano };
      const cmp = feeIlExactCompare(at, thresholdPpb);
      // Some (threshold, scale) pairs hit equality; nudge into equality if the
      // floor landed one unit below.
      const exactInput = cmp === 0 ? at : cmp < 0 ? { ...at, feesNano: feesNano + 1n } : at;
      const finalCmp = feeIlExactCompare(exactInput, thresholdPpb);
      expect(finalCmp, `${kind} equality reachable`).toBe(0);
      // Strict inequality: equality never fires a gate.
      expect(
        feeIlExactExitFires(exactInput, {
          feesMeasured: true,
          mature: true,
          binUtilizationKnown: true,
        }),
      ).toBe(false);
      expect(feeIlExactEnterBlocked(exactInput, true, true, thresholdPpb)).toBe(false);
      expect(feeIlExactCandidateFeeLegPasses(exactInput, true, thresholdPpb)).toBe(false);
      // One step below fires; one step above clears.
      const below =
        finalCmp === 0 ? { ...exactInput, feesNano: exactInput.feesNano - 1n } : exactInput;
      expect(feeIlExactCompare(below, thresholdPpb)).toBe(-1);
      expect(feeIlExactEnterBlocked(below, true, true, thresholdPpb)).toBe(true);
      const above = { ...exactInput, feesNano: exactInput.feesNano + 1n };
      expect(feeIlExactCompare(above, thresholdPpb)).toBe(1);
      expect(feeIlExactCandidateFeeLegPasses(above, true, thresholdPpb)).toBe(true);
    }
  });

  it("near-boundary decisions match the float oracle outside the quantization band", () => {
    const rnd = mulberry32(99);
    const thresholds = [0.5, 1.2, 1.8, 3.0];
    const deltas = [1e-5, 1e-4, 1e-3];
    for (let i = 0; i < 150; i++) {
      const { pool, binArray, drift } = makeScenario(rnd, true);
      const ilUsd = estimateDailyIlUsd(pool, binArray, drift);
      if (!(ilUsd > 0)) continue;
      for (const threshold of thresholds) {
        for (const delta of deltas) {
          for (const sign of [-1, 1]) {
            pool.fees24hUsd = ilUsd * threshold * (1 + sign * delta);
            const ratio = DLMMStrategy.computeFeeIlRatio(pool, binArray, drift);
            const exact = exactInputFor(pool, binArray, drift);
            const thresholdPpb = BigInt(Math.round(threshold * 1e9));
            expect(
              feeIlExactCompare(exact, thresholdPpb) < 0,
              `threshold=${threshold} delta=${sign * delta} ratio=${ratio}`,
            ).toBe(ratio < threshold);
          }
        }
      }
    }
  });

  it("fallback branch (no price history) matches the bin-step proxy", () => {
    const rnd = mulberry32(12345);
    for (let i = 0; i < 300; i++) {
      const { pool, binArray } = makeScenario(rnd, false);
      const ratio = DLMMStrategy.computeFeeIlRatio(pool, binArray);
      const exact = exactInputFor(pool, binArray, undefined);
      expect(exact.hasDrift).toBe(false);
      const minPpb = 1_200_000_000n;
      for (const feesMeasured of [true, false]) {
        expect(feeIlExactEnterBlocked(exact, true, feesMeasured, minPpb)).toBe(
          floatEnterBlocked(ratio, true, feesMeasured, 1.2),
        );
        expect(feeIlExactCandidateFeeLegPasses(exact, feesMeasured, 1_800_000_000n)).toBe(
          floatCandidateFeeLegPasses(ratio, feesMeasured, 1.2),
        );
        expect(
          feeIlExactExitFires(exact, {
            feesMeasured,
            mature: true,
            binUtilizationKnown: true,
          }),
        ).toBe(
          feeIlExitFires({
            feeIlRatio: ratio,
            feesMeasured,
            mature: true,
            binUtilizationKnown: true,
          }),
        );
      }
    }
  });

  it("edge cases: zero TVL, zero fees, flat drift, cap at 20", () => {
    const base: FeeIlExactInput = {
      feesNano: 1_000_000_000n,
      tvlNano: 100_000_000_000_000n,
      ratioPpt: 1_020_000_000_000n,
      elapsedMs: 600_000n,
      concPpb: 4_000_000_000n,
      hasDrift: true,
      binStep: 10n,
    };
    // Zero TVL → ratio 0, always below every positive threshold.
    expect(feeIlExactCompare({ ...base, tvlNano: 0n }, 500_000_000n)).toBe(-1);
    // Flat drift (ratio 1) → IL 0 → fees yield the 20 cap.
    expect(feeIlExactCompare({ ...base, ratioPpt: PPT }, 20_000_000_000n)).toBe(0);
    expect(feeIlExactCompare({ ...base, ratioPpt: PPT }, 5_000_000_000n)).toBe(1);
    expect(feeIlExactCompare({ ...base, ratioPpt: PPT, feesNano: 0n }, 1_000_000_000n)).toBe(-1);
    // The Model's own cap: a huge ratio compares equal at 20, below anything above.
    const hugeFees = { ...base, feesNano: 10_000_000_000_000_000_000n };
    expect(feeIlExactCompare(hugeFees, 20_000_000_000n)).toBe(0);
    expect(feeIlExactCompare(hugeFees, 20_000_000_001n)).toBe(-1);
    expect(feeIlExactCompare(hugeFees, 19_000_000_000n)).toBe(1);
    // Ratio clamped to [0.5, 2] by the model even if the input is out of range.
    for (const threshold of [500_000_000n, 3_000_000_000n, 20_000_000_000n]) {
      expect(feeIlExactCompare({ ...base, ratioPpt: PPT * 5n }, threshold)).toBe(
        feeIlExactCompare({ ...base, ratioPpt: 2n * PPT }, threshold),
      );
      expect(feeIlExactCompare({ ...base, ratioPpt: PPT / 10n }, threshold)).toBe(
        feeIlExactCompare({ ...base, ratioPpt: PPT / 2n }, threshold),
      );
    }
  });

  it("integer concentration ppb matches the float multiplier", () => {
    const rnd = mulberry32(4242);
    for (let i = 0; i < 500; i++) {
      const u = (lo: number, hi: number) => lo + (hi - lo) * rnd();
      const activeBinId = 100;
      const bins = Array.from({ length: Math.round(u(1, 40)) }, () => ({
        binId: activeBinId + Math.round(u(-20, 20)),
        price: 1,
        reserveX: 1n,
        reserveY: 1n,
        liquiditySupply: BigInt(Math.round(u(1, 1_000_000))),
      }));
      const binArray: BinArray = {
        lowerBinId: 80,
        upperBinId: 120,
        bins,
        activeBinId,
        binStep: 10,
        reservesKnown: true,
      };
      let weightSum = 0n;
      let distanceSum = 0n;
      for (const b of bins) {
        weightSum += b.liquiditySupply;
        distanceSum += b.liquiditySupply * BigInt(Math.abs(b.binId - activeBinId));
      }
      const exactPpb = feeIlExactConcentrationPpb(weightSum, distanceSum);
      const floatPpb = BigInt(Math.round(computeConcentrationMultiplier(binArray) * 1e9));
      expect(exactPpb).toBe(floatPpb);
    }
  });

  it("measured-fee provenance helper is the boolean the kernel reads", () => {
    expect(hasMeasuredFees({ provenance: "datapi" })).toBe(true);
    expect(hasMeasuredFees({ provenance: "geckoterminal" })).toBe(false);
    expect(hasMeasuredFees({ provenance: "heuristic" })).toBe(false);
  });
});
