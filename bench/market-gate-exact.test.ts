/**
 * Parity-grade tests for the integer-exact market-gate fee-APR / turnover
 * compares (F12, docs/money-float-audit.md): a seeded integer-vs-legacy-float
 * sweep across TVL, fees, volume and threshold ranges, boundary rows at the
 * exact thresholds, and the pinned legitimate differences (half-micro-USD
 * operand quantization and half-ppm threshold rounding).
 */
import { describe, expect, it } from "vitest";
import { gateAndRankMarketPoolsOracle } from "./market-gate-oracle-decisions.js";
import {
  feeAprThresholdPpm,
  turnoverThresholdPpm,
  type MarketGateConfig,
} from "../engine/market-gate.js";
import {
  feeAprBelowFloorMicro,
  turnoverAboveCeilingMicro,
  turnoverBelowFloorMicro,
} from "../scripts/blood/oracle-market-gate.js";
import { usdToMicroUsd } from "../engine/fixed-usd.js";
import type { DiscoveredPool } from "../engine/services.js";

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function logUniform(rand: () => number, lo: number, hi: number): number {
  return 10 ** (Math.log10(lo) + rand() * (Math.log10(hi) - Math.log10(lo)));
}

/** The pre-F12 float expressions, kept verbatim as the comparison oracle. */
function legacyFeeAprBelow(feesUsd: number, tvlUsd: number, minAprPct: number): boolean {
  return (feesUsd * 365 * 100) / tvlUsd < minAprPct;
}

function legacyTurnoverBelow(volumeUsd: number, tvlUsd: number, minTurnover: number): boolean {
  return volumeUsd / tvlUsd < minTurnover;
}

function legacyTurnoverAbove(volumeUsd: number, tvlUsd: number, maxTurnover: number): boolean {
  return volumeUsd / tvlUsd > maxTurnover;
}

/** Quantized micro-USD operand for a non-negative USD double. */
function micro(valueUsd: number): bigint {
  const quantized = usdToMicroUsd(valueUsd);
  if (quantized === null || quantized < 0n) throw new Error(`bad fixture USD: ${valueUsd}`);
  return quantized;
}

describe("market-gate fee APR / turnover integer compares (F12)", () => {
  it("threshold conversions land on the integer ppm grids", () => {
    expect(feeAprThresholdPpm(100)).toBe(1_000_000);
    expect(feeAprThresholdPpm(25)).toBe(250_000);
    expect(feeAprThresholdPpm(500)).toBe(5_000_000);
    expect(feeAprThresholdPpm(12.5)).toBe(125_000);
    expect(turnoverThresholdPpm(0.02)).toBe(20_000);
    expect(turnoverThresholdPpm(50)).toBe(50_000_000);
  });

  it("matches the float fee-APR decision across a seeded sweep", () => {
    const rand = seeded(0xf12);
    const aprPercents = [0, 1, 10, 25, 25.5, 50, 100, 200, 500, 1_000, 12_345];
    let mismatches = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const tvlUsd = logUniform(rand, 1e-3, 1e9);
      const feesUsd = logUniform(rand, 1e-7, 1e7);
      const minAprPct = aprPercents[Math.floor(rand() * aprPercents.length)]!;
      const tvlMicro = micro(tvlUsd);
      const feesMicro = micro(feesUsd);
      const minAprPpm = feeAprThresholdPpm(minAprPct);
      const integer = feeAprBelowFloorMicro(feesMicro, tvlMicro, minAprPpm);
      const float = legacyFeeAprBelow(feesUsd, tvlUsd, minAprPct);
      if (integer === float) continue;
      mismatches += 1;
      // Only a boundary-band difference is legitimate: each operand is within
      // 0.5 micro-USD and the threshold within 0.5 ppm (5e-5 percent).
      const feeApr = (feesUsd * 365 * 100) / tvlUsd;
      const bound =
        (0.5e-6 * 365 * 100) / tvlUsd +
        (feeApr * 0.5e-6) / tvlUsd +
        0.5e-4 +
        Number.EPSILON * Math.abs(feeApr) * 1000;
      expect(Math.abs(feeApr - minAprPct)).toBeLessThanOrEqual(bound);
    }
    // The sweep is dominated by exact agreement; only quantization-band rows differ.
    expect(mismatches).toBeLessThan(200);
  });

  it("matches the float turnover decisions across a seeded sweep", () => {
    const rand = seeded(0x7a12);
    const minRatios = [0.0001, 0.01, 0.02, 0.05, 0.2, 1, 10];
    const maxRatios = [1, 10, 50, 100, 1_000, 1_000_000];
    let mismatches = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const tvlUsd = logUniform(rand, 1e-3, 1e9);
      const volumeUsd = logUniform(rand, 1e-7, 1e10);
      const minRatio = minRatios[Math.floor(rand() * minRatios.length)]!;
      const maxRatio = maxRatios[Math.floor(rand() * maxRatios.length)]!;
      const tvlMicro = micro(tvlUsd);
      const volumeMicro = micro(volumeUsd);
      const turnover = volumeUsd / tvlUsd;
      const band =
        0.5e-6 / tvlUsd + (turnover * 0.5e-6) / tvlUsd + 0.5e-6 + Number.EPSILON * turnover * 10;

      const intBelow = turnoverBelowFloorMicro(
        volumeMicro,
        tvlMicro,
        turnoverThresholdPpm(minRatio),
      );
      const floatBelow = legacyTurnoverBelow(volumeUsd, tvlUsd, minRatio);
      if (intBelow !== floatBelow) {
        mismatches += 1;
        expect(Math.abs(turnover - minRatio)).toBeLessThanOrEqual(band);
      }

      const intAbove = turnoverAboveCeilingMicro(
        volumeMicro,
        tvlMicro,
        turnoverThresholdPpm(maxRatio),
      );
      const floatAbove = legacyTurnoverAbove(volumeUsd, tvlUsd, maxRatio);
      if (intAbove !== floatAbove) {
        mismatches += 1;
        expect(Math.abs(turnover - maxRatio)).toBeLessThanOrEqual(band);
      }
    }
    expect(mismatches).toBeLessThan(400);
  });

  it("is strict at the exact integer boundaries and pins off-grid threshold rounding", () => {
    // TVL 365 USD, fees 1 USD, 100% APR floor: exact equality is admitted.
    const tvl365 = micro(365);
    const oneUsd = micro(1);
    expect(feeAprBelowFloorMicro(oneUsd, tvl365, feeAprThresholdPpm(100))).toBe(false);
    expect(feeAprBelowFloorMicro(oneUsd - 1n, tvl365, feeAprThresholdPpm(100))).toBe(true);
    expect(feeAprBelowFloorMicro(oneUsd + 1n, tvl365, feeAprThresholdPpm(100))).toBe(false);

    // Off-grid threshold percentage rounds to the nearest ppm of the fraction:
    // 100.00004% and 100.00006% sit on either side of the 100% grid point.
    expect(feeAprThresholdPpm(100.00004)).toBe(1_000_000);
    expect(feeAprThresholdPpm(100.00006)).toBe(1_000_001);
    const exact100 = legacyFeeAprBelow(1, 365, 100.00004);
    expect(exact100).toBe(true); // 100% < 100.00004% in float, equal on the rounded grid
    expect(feeAprBelowFloorMicro(oneUsd, tvl365, feeAprThresholdPpm(100.00004))).toBe(false);

    // Turnover bounds: 50_000 USD TVL -> 0.02 = 1_000 USD, 50x = 2_500_000 USD.
    const tvl50k = micro(50_000);
    expect(turnoverBelowFloorMicro(micro(1_000), tvl50k, turnoverThresholdPpm(0.02))).toBe(false);
    expect(turnoverBelowFloorMicro(micro(1_000) - 1n, tvl50k, turnoverThresholdPpm(0.02))).toBe(
      true,
    );
    expect(turnoverAboveCeilingMicro(micro(2_500_000), tvl50k, turnoverThresholdPpm(50))).toBe(
      false,
    );
    expect(turnoverAboveCeilingMicro(micro(2_500_000) + 1n, tvl50k, turnoverThresholdPpm(50))).toBe(
      true,
    );
  });

  it("keeps missing/unknown metadata semantics unchanged through the gate", () => {
    const SOL = "So11111111111111111111111111111111111111112";
    const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const base: MarketGateConfig = {
      minTvlUsd: 0,
      minFeeApr: 100,
      minVolumeTurnover: 0.02,
      maxVolumeTurnover: 50,
      minHolders: 0,
      minPoolAgeHours: 0,
      minBinStep: 2,
      maxBinStep: 200,
      stablecoinMints: new Set([USDC]),
    };
    const pool = (overrides: Partial<DiscoveredPool> & { address: string }): DiscoveredPool => {
      const { address, ...rest } = overrides;
      return {
        address,
        tvlUsd: 365_000,
        volume24hUsd: 7_300, // turnover 0.02 exactly
        fees24hUsd: 1_000, // APR 100% exactly
        apr: 1,
        binStep: 20,
        tokenX: SOL,
        tokenY: USDC,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        tokenXVerified: true,
        tokenYVerified: true,
        tokenXFreezeDisabled: true,
        tokenYFreezeDisabled: true,
        ...rest,
      };
    };

    // Exact boundaries admit; absent fee windows (unknown) fail open.
    const admitted = gateAndRankMarketPoolsOracle([pool({ address: "boundary" })], base);
    expect(admitted.ranked.map((r) => r.pool.address)).toEqual(["boundary"]);

    // One micro-USD below either floor rejects through the exact compare.
    const lowFee = gateAndRankMarketPoolsOracle(
      [pool({ address: "low-fee", fees24hUsd: 999.999999 })],
      base,
    );
    expect(lowFee.ranked).toHaveLength(0);
    expect(lowFee.rejected[0]!.reason).toContain("fee APR");

    const lowTurnover = gateAndRankMarketPoolsOracle(
      [pool({ address: "low-turnover", volume24hUsd: 7_299.999999 })],
      base,
    );
    expect(lowTurnover.ranked).toHaveLength(0);
    expect(lowTurnover.rejected[0]!.reason).toContain("volume turnover");

    // Non-finite / missing activity keeps rejecting as today.
    const missingFees = gateAndRankMarketPoolsOracle(
      [pool({ address: "no-fees", fees24hUsd: Number.NaN })],
      base,
    );
    expect(missingFees.rejected[0]!.reason).toBe("no 24h fees");
    const missingVolume = gateAndRankMarketPoolsOracle(
      [pool({ address: "no-volume", volume24hUsd: Number.NaN })],
      base,
    );
    expect(missingVolume.rejected[0]!.reason).toBe("no 24h volume");
  });

  it("uses the stored tvlUsdMicro field when present", () => {
    const SOL = "So11111111111111111111111111111111111111112";
    const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const base: MarketGateConfig = {
      minTvlUsd: 0,
      minFeeApr: 100,
      minVolumeTurnover: 0.02,
      maxVolumeTurnover: 50,
      minHolders: 0,
      minPoolAgeHours: 0,
      minBinStep: 2,
      maxBinStep: 200,
      stablecoinMints: new Set([USDC]),
    };
    const pool = (tvlUsdMicro: number | undefined): DiscoveredPool => ({
      address: "stored-micro",
      tvlUsd: 365,
      tvlUsdMicro,
      volume24hUsd: 7.3,
      fees24hUsd: 1,
      apr: 1,
      binStep: 20,
      tokenX: SOL,
      tokenY: USDC,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tokenXVerified: true,
      tokenYVerified: true,
      tokenXFreezeDisabled: true,
      tokenYFreezeDisabled: true,
    });
    // The stored micro field wins over the float: one micro-USD more TVL
    // puts the pool just below the exact 100% floor and rejects it.
    const rejected = gateAndRankMarketPoolsOracle([pool(365_000_001)], base);
    expect(rejected.ranked).toHaveLength(0);
    expect(rejected.rejected[0]!.reason).toContain("fee APR");
    // A float-only legacy row quantizes identically and admits at the boundary.
    const admitted = gateAndRankMarketPoolsOracle([pool(undefined)], base);
    expect(admitted.ranked).toHaveLength(1);
  });
});
