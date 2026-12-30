/**
 * Fixed-point quantization agreement sweep for the `scoring` Blood family
 * (LP-score diagnostic classification/weighting, System One observed-event
 * labels and promotion-readiness threshold checks).
 *
 * Every decision kernel compares exact integers over a documented quantization
 * grid (LP pico-USD, labels/promotion nano-USD). This test pins the boundary
 * band: whenever the integer decision differs from the float decision on the
 * unquantized inputs, the unquantized ratio must sit within a relative
 * 1e-7 band of the threshold. Amounts stay in the documented domain so the
 * grid is finer than that band.
 */
import { describe, expect, it } from "vitest";
import {
  lpCoverageOracle,
  lpProfitSourceOracle,
  lpWeightedCentiOracle,
  lpWinClassOracle,
  promotionThresholdsOracle,
  systemOneLabelsOracle,
  type LabelPointInput,
} from "../scripts/blood/oracle-scoring.js";
import { deriveObservedEventLabels } from "../engine/systemone-calibration.js";

const PICO = 1e12;
const NANO = 1e9;
const BAND = 1e-7;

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

function relClose(value: number, threshold: number): boolean {
  return Math.abs(value - threshold) / Math.abs(threshold) <= BAND;
}

function floatWinClass(pnl: number, deposits: number): number {
  const band = Math.abs(deposits) * 0.0001;
  if (pnl > band) return 0;
  if (Math.abs(pnl) <= band) return 1;
  return 2;
}

function floatProfitSource(
  netPositive: boolean,
  fees: number,
  rewards: number,
  liquidity: number,
): number {
  if (!netPositive) return 4;
  const total = fees + rewards + liquidity;
  if (!(total > 0)) return 3;
  const shares: Array<[number, number]> = [
    [0, fees / total],
    [1, rewards / total],
    [2, liquidity / total],
  ];
  shares.sort((a, b) => b[1] - a[1]);
  const top = shares[0]!;
  return top[1] >= 0.6 ? top[0] : 3;
}

describe("scoring integer kernels: quantization agreement band", () => {
  it("LP win/neutral/loss agrees outside the ≤1e-7 relative boundary band", () => {
    const rand = seeded(20261230);
    let mismatches = 0;
    for (let i = 0; i < 8_000; i += 1) {
      const deposits = logUniform(rand, 10, 900);
      const boundary = deposits * 0.0001;
      const jitter = 10 ** (-6 - rand() * 3);
      const pnl = (rand() > 0.5 ? 1 : -1) * boundary * (1 + jitter);
      const integer = lpWinClassOracle({
        pnlNegative: pnl < 0,
        pnlPico: Math.round(Math.abs(pnl) * PICO),
        depositsPico: Math.round(deposits * PICO),
      });
      const float = floatWinClass(pnl, deposits);
      if (integer !== float) {
        mismatches += 1;
        expect(relClose(Math.abs(pnl), boundary)).toBe(true);
      }
    }
    expect(mismatches).toBeLessThan(200);
  });

  it("LP profit-source share agrees outside the ≤1e-7 relative boundary band", () => {
    const rand = seeded(20261231);
    let mismatches = 0;
    for (let i = 0; i < 8_000; i += 1) {
      const fees = logUniform(rand, 0.05, 5_000);
      const rewards = logUniform(rand, 0.05, 5_000);
      const liquidity = logUniform(rand, 0, 5_000);
      const total = fees + rewards + liquidity;
      const topShare = Math.max(fees, rewards, liquidity) / total;
      if (Math.abs(topShare - 0.6) > 0.05) continue;
      const integer = lpProfitSourceOracle({
        netPositive: true,
        feesNano: Math.round(fees * NANO),
        rewardsNano: Math.round(rewards * NANO),
        liquidityNano: Math.round(liquidity * NANO),
      });
      const float = floatProfitSource(true, fees, rewards, liquidity);
      if (integer !== float) {
        mismatches += 1;
        expect(relClose(topShare, 0.6)).toBe(true);
        expect(Math.abs(topShare - 0.6) / 0.6).toBeLessThanOrEqual(BAND);
      }
    }
    expect(mismatches).toBeLessThan(50);
  });

  it("promotion profit-factor and drawdown gates agree outside the boundary band", () => {
    const rand = seeded(20261232);
    let pfMismatches = 0;
    for (let i = 0; i < 8_000; i += 1) {
      const grossLosses = logUniform(rand, 10, 10_000);
      const threshold = 1.1;
      const grossWins =
        grossLosses * threshold * (1 + (rand() > 0.5 ? 1 : -1) * 10 ** (-8 - rand() * 3));
      const integer = promotionThresholdsOracle({
        liveSpanKnown: true,
        liveSpanMs: 120 * 86_400_000,
        minLiveMs: 90 * 86_400_000,
        pricedCloses: 150,
        minPricedCloses: 100,
        grossWinsNano: Math.round(grossWins * NANO),
        grossLossesNano: Math.round(grossLosses * NANO),
        minProfitFactorPpm: 1_100_000,
        profitFactorUnbounded: false,
        netNegative: false,
        netAbsNano: 1,
        minMeanNetNano: 0,
        drawdownKnown: false,
        maxDrawdownNano: 0,
        totalDepositedNano: 0,
        maxDrawdownPpm: 0,
      }).profitFactorPass;
      const float = grossWins / grossLosses >= threshold;
      if (integer !== float) {
        pfMismatches += 1;
        expect(relClose(grossWins / grossLosses, threshold)).toBe(true);
      }
    }
    expect(pfMismatches).toBeLessThan(200);

    let ddMismatches = 0;
    for (let i = 0; i < 8_000; i += 1) {
      const total = logUniform(rand, 1_000, 1_000_000);
      const drawdown = total * 0.2 * (1 + (rand() > 0.5 ? 1 : -1) * 10 ** (-8 - rand() * 3));
      const integer = promotionThresholdsOracle({
        liveSpanKnown: true,
        liveSpanMs: 120 * 86_400_000,
        minLiveMs: 90 * 86_400_000,
        pricedCloses: 150,
        minPricedCloses: 100,
        grossWinsNano: 1,
        grossLossesNano: 1,
        minProfitFactorPpm: 1_100_000,
        profitFactorUnbounded: false,
        netNegative: false,
        netAbsNano: 1,
        minMeanNetNano: 0,
        drawdownKnown: true,
        maxDrawdownNano: Math.round(drawdown * NANO),
        totalDepositedNano: Math.round(total * NANO),
        maxDrawdownPpm: 200_000,
      }).maxDrawdownPass;
      const float = (drawdown / total) * 100 <= 20;
      if (integer !== float) {
        ddMismatches += 1;
        expect(relClose(drawdown / total, 0.2)).toBe(true);
      }
    }
    expect(ddMismatches).toBeLessThan(200);
  });

  it("System One label thresholds agree outside the ≤1e-7 relative boundary band", () => {
    const rand = seeded(20261233);
    let mismatches = 0;
    for (let i = 0; i < 4_000; i += 1) {
      const tvl = logUniform(rand, 10, 100_000);
      const peakVolume = tvl * 5 * (1 + (rand() > 0.5 ? 1 : -1) * 10 ** (-8 - rand() * 3));
      const lastVolume = tvl * 1.25 * (1 + (rand() > 0.5 ? 1 : -1) * 10 ** (-8 - rand() * 3));
      const floatLabels = deriveObservedEventLabels({
        openedAt: 0,
        closedAt: 1,
        snapshots: [
          {
            timestamp: 0,
            tvlUsd: tvl,
            volume24hUsd: peakVolume,
            fees24hUsd: 0,
            statsSource: "datapi",
          },
          {
            timestamp: 1,
            tvlUsd: tvl,
            volume24hUsd: lastVolume,
            fees24hUsd: 0,
            statsSource: "datapi",
          },
        ],
      });
      const encoded = (value: boolean | null): number => (value === null ? 0 : value ? 1 : 2);
      const toPoint = (volume: number): LabelPointInput => ({
        source: 1,
        tvlKnown: true,
        tvlNano: Math.round(tvl * NANO),
        volumeKnown: true,
        volumeNano: Math.round(volume * NANO),
        feesKnown: true,
        feesNano: 0,
      });
      const integer = systemOneLabelsOracle({
        points: [toPoint(peakVolume), toPoint(lastVolume)],
      });
      const floatWash = encoded(floatLabels.washManipulation);
      if (integer.wash !== floatWash) {
        mismatches += 1;
        const peakRatio = peakVolume / tvl;
        const lastShare = lastVolume / peakVolume;
        expect(relClose(peakRatio, 5) || relClose(lastShare, 0.25)).toBe(true);
      }
    }
    expect(mismatches).toBeLessThan(200);
  });

  it("weighted centi score is exact apart from documented .5 tie IEEE drift", () => {
    const rand = seeded(20261234);
    for (let i = 0; i < 4_000; i += 1) {
      const input = {
        profitCenti: Math.floor(rand() * 10_001),
        capitalCenti: Math.floor(rand() * 10_001),
        feeCenti: Math.floor(rand() * 10_001),
        consistencyCenti: Math.floor(rand() * 10_001),
        lossCenti: Math.floor(rand() * 10_001),
      };
      const integer = lpWeightedCentiOracle(input);
      const sum =
        30 * input.profitCenti +
        20 * input.capitalCenti +
        20 * input.feeCenti +
        15 * input.consistencyCenti +
        15 * input.lossCenti;
      const exact = Math.floor((sum + 50) / 100);
      if (sum % 100 !== 50) expect(integer).toBe(exact);
      else expect(Math.abs(integer - exact)).toBeLessThanOrEqual(1);
    }
  });

  it("LP coverage guard is an exact integer predicate", () => {
    expect(
      lpCoverageOracle({ scored: 12, incomplete: 2, rentUnaccounted: 1, activeWeeks: 4 }),
    ).toEqual({
      complete: true,
      level: 2,
      ready: true,
    });
    expect(
      lpCoverageOracle({ scored: 11, incomplete: 4, rentUnaccounted: 0, activeWeeks: 4 }),
    ).toEqual({
      complete: false,
      level: 1,
      ready: false,
    });
  });
});
