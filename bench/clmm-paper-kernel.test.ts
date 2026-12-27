import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  belowMarketQuoteRange,
  computeClmmFeeShare,
  computeClmmLpValueUsd,
  computeClmmPaperFeeAccrual,
  computeClmmPaperFlatFeeAccrual,
  computeClmmSingleSidedYValueUsd,
  normalizeClmmPaperObservation,
} from "../engine/venues/clmm-paper-kernel.js";
import { priceFromTick } from "../engine/venue-math.js";
import { FEE_CAPTURE_REFERENCE_SPAN_PCT } from "../engine/fee-capture.js";

/**
 * Failure modes this suite exists to catch:
 * 1. Below-market single-sided geometry drifting from the live tick plan
 *    (a band that is not strictly below the active tick, off the spacing
 *    grid, inverted, or priced from the wrong tick).
 * 2. The quote-only mark fabricating value: any price at/above the band must
 *    be worth exactly the deposit (100% SOL), the in-range curve must match
 *    the exact CLMM formulas, and the below-band leg must take the full X
 *    downside.
 * 3. Fee accrual silently reintroducing concentration inflation (the flat
 *    share must be exactly size/TVL) or accruing out of range.
 * 4. Normalization dropping the additive stable-fee/rank fields or changing
 *    the legacy 8-field view.
 */

describe("below-market single-sided Y geometry", () => {
  it("builds a spacing-aligned band strictly below the active tick", () => {
    const range = belowMarketQuoteRange({
      priceNative: 1,
      currentTick: 0,
      tickSpacing: 4,
      halfWidthPct: 0.15,
      decimalsX: 9,
      decimalsY: 9,
    });
    expect(range).not.toBeNull();
    if (range === null) return;
    expect(range.upperTick).toBe(-4);
    expect(range.lowerTick).toBe(-3_032);
    expect(Math.abs(range.lowerTick % 4)).toBe(0);
    expect(Math.abs(range.upperTick % 4)).toBe(0);
    expect(range.upperTick).toBeLessThan(0);
    expect(range.lowerTick).toBeLessThan(range.upperTick);
    expect(range.lowerPrice).toBeGreaterThan(0);
    expect(range.upperPrice).toBeLessThan(1);
    expect(range.lowerPrice).toBeLessThan(range.upperPrice);
    // Human prices are derived from the recorded ticks (not a freehand band).
    expect(range.upperPrice).toBeCloseTo((priceFromTick(-4) ?? 0) * 1, 12);
    expect(range.lowerPrice).toBeCloseTo((priceFromTick(-3_032) ?? 0) * 1, 12);
  });

  it("resolves decimal scaling correctly for a 9/6 SOL-quoted pair", () => {
    const entryPrice = 1_000;
    const range = belowMarketQuoteRange({
      priceNative: entryPrice,
      currentTick: 0,
      tickSpacing: 4,
      halfWidthPct: 0.15,
      decimalsX: 9,
      decimalsY: 6,
    });
    expect(range).not.toBeNull();
    if (range === null) return;
    // The active tick's human price is the observed entry price; the upper
    // bound is one spacing step below it.
    expect(range.upperPrice).toBeLessThan(entryPrice);
    expect(range.upperPrice / entryPrice).toBeGreaterThan(0.9995);
    expect(range.lowerPrice / entryPrice).toBeLessThan(0.8);
  });

  it("fails closed on invalid prices, spacing, ticks, or decimals", () => {
    const valid = {
      priceNative: 1,
      currentTick: 0,
      tickSpacing: 4,
      halfWidthPct: 0.15,
      decimalsX: 9,
      decimalsY: 9,
    } as const;
    for (const broken of [
      { ...valid, priceNative: Number.NaN },
      { ...valid, priceNative: 0 },
      { ...valid, currentTick: Number.NaN },
      { ...valid, currentTick: 1.5 },
      { ...valid, tickSpacing: 0 },
      { ...valid, tickSpacing: 2.5 },
      { ...valid, halfWidthPct: 0 },
      { ...valid, halfWidthPct: 1 },
      { ...valid, decimalsX: null },
      { ...valid, decimalsY: 2.5 },
    ]) {
      expect(belowMarketQuoteRange(broken)).toBeNull();
    }
  });

  it("property: the band is aligned, strictly below the active tick, and priced consistently", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -400_000, max: 400_000 }),
        fc.integer({ min: 1, max: 64 }),
        fc.double({ min: 0.01, max: 0.9, noNaN: true }),
        fc.integer({ min: 0, max: 9 }),
        fc.integer({ min: 0, max: 9 }),
        (currentTick, tickSpacing, halfWidthPct, decimalsX, decimalsY) => {
          const activeAligned = Math.floor(currentTick / tickSpacing) * tickSpacing;
          const humanPrice = (priceFromTick(activeAligned) ?? 1) * 10 ** (decimalsX - decimalsY);
          if (!(humanPrice > 0) || !Number.isFinite(humanPrice)) return;
          const range = belowMarketQuoteRange({
            priceNative: humanPrice,
            currentTick,
            tickSpacing,
            halfWidthPct,
            decimalsX,
            decimalsY,
          });
          if (range === null) return;
          expect(range.upperTick).toBe(activeAligned - tickSpacing);
          expect(Math.abs(range.upperTick % tickSpacing)).toBe(0);
          expect(Math.abs(range.lowerTick % tickSpacing)).toBe(0);
          expect(range.lowerTick).toBeLessThan(range.upperTick);
          expect(range.lowerPrice).toBeLessThan(range.upperPrice);
        },
      ),
      { numRuns: 200, seed: 401 },
    );
  });
});

describe("single-sided Y paper mark", () => {
  const range = { lowerPrice: 0.5, upperPrice: 1 };
  const depositedUsd = 100;

  it("is worth exactly the deposit at or above the upper bound (100% SOL, no fake yield)", () => {
    for (const currentPrice of [1, 1.2, 3]) {
      expect(computeClmmSingleSidedYValueUsd({ ...range, depositedUsd, currentPrice })).toBeCloseTo(
        depositedUsd,
        12,
      );
    }
  });

  it("matches the exact CLMM curve halfway into the band", () => {
    const mid = (range.lowerPrice + range.upperPrice) / 2;
    const L = 1 / (Math.sqrt(range.upperPrice) - Math.sqrt(range.lowerPrice));
    const x = L * (1 / Math.sqrt(mid) - 1 / Math.sqrt(range.upperPrice));
    const y = L * (Math.sqrt(mid) - Math.sqrt(range.lowerPrice));
    expect(
      computeClmmSingleSidedYValueUsd({ ...range, depositedUsd, currentPrice: mid }),
    ).toBeCloseTo(depositedUsd * (x * mid + y), 10);
  });

  it("converts 100% into token X and takes the full downside below the band", () => {
    const dump = range.lowerPrice * 0.5;
    const L = 1 / (Math.sqrt(range.upperPrice) - Math.sqrt(range.lowerPrice));
    const x = L * (1 / Math.sqrt(range.lowerPrice) - 1 / Math.sqrt(range.upperPrice));
    expect(
      computeClmmSingleSidedYValueUsd({ ...range, depositedUsd, currentPrice: dump }),
    ).toBeCloseTo(depositedUsd * x * dump, 10);
    expect(x * dump).toBeLessThan(0.5);
  });

  it("scales the native SOL mark by the quote-USD move", () => {
    const native = computeClmmSingleSidedYValueUsd({
      ...range,
      depositedUsd,
      currentPrice: 0.6,
    });
    expect(
      computeClmmSingleSidedYValueUsd({
        ...range,
        depositedUsd,
        currentPrice: 0.6,
        entryQuotePriceUsd: 150,
        currentQuotePriceUsd: 300,
      }),
    ).toBeCloseTo(native * 2, 10);
  });

  it("fails closed to the cost basis and never produces NaN/negative", () => {
    for (const invalid of [
      { ...range, depositedUsd, currentPrice: Number.NaN },
      { ...range, depositedUsd, currentPrice: Number.POSITIVE_INFINITY },
      { ...range, depositedUsd, currentPrice: 0 },
      { ...range, depositedUsd, currentPrice: -1 },
      { ...range, depositedUsd: -10, currentPrice: 0.7 },
      { lowerPrice: 1, upperPrice: 0.5, depositedUsd, currentPrice: 0.7 },
    ]) {
      const value = computeClmmSingleSidedYValueUsd(invalid);
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
    expect(
      computeClmmSingleSidedYValueUsd({
        depositedUsd: -10,
        lowerPrice: 0.5,
        upperPrice: 1,
        currentPrice: 0.7,
      }),
    ).toBe(0);
  });

  it("property: mark is finite, non-negative, bounded by the deposit above the band, and monotone in price", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 100, noNaN: true }),
        fc.double({ min: 0.01, max: 0.5, noNaN: true }),
        fc.double({ min: 0.1, max: 5, noNaN: true }),
        fc.double({ min: 0, max: 100_000, noNaN: true }),
        (lowerPrice, width, priceMove, depositedUsd) => {
          const upperPrice = lowerPrice * (1 + width);
          const currentPrice = lowerPrice * priceMove;
          const value = computeClmmSingleSidedYValueUsd({
            depositedUsd,
            lowerPrice,
            upperPrice,
            currentPrice,
          });
          expect(Number.isFinite(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(0);
          if (priceMove >= 1 + width) {
            expect(value).toBeCloseTo(depositedUsd, 8);
          }
          const higher = currentPrice * 1.0001;
          const valueAtHigher = computeClmmSingleSidedYValueUsd({
            depositedUsd,
            lowerPrice,
            upperPrice,
            currentPrice: higher,
          });
          expect(valueAtHigher).toBeGreaterThanOrEqual(value - 1e-6);
        },
      ),
      { numRuns: 200, seed: 402 },
    );
  });
});

describe("flat (no-concentration) paper fee accrual", () => {
  const accrualBase = {
    fees24hUsd: 500,
    poolTvlUsd: 20_000,
    positionSizeUsd: 100,
    entryPrice: 100,
    lowerPrice: 85,
    upperPrice: 115,
    refreshIntervalMs: 60_000,
  };

  it("accrues exactly the size/TVL share with no concentration multiplier", () => {
    const accrual = computeClmmPaperFlatFeeAccrual({
      ...accrualBase,
      currentPrice: 100,
      elapsedMs: 60_000,
    });
    expect(accrual).toBeCloseTo(500 * (100 / 20_000) * (60_000 / 86_400_000), 12);
    // The concentrated (legacy) model is 5× the flat share for this ±15% band.
    expect(
      computeClmmPaperFeeAccrual({ ...accrualBase, currentPrice: 100, elapsedMs: 60_000 }),
    ).toBeCloseTo(accrual * 5, 12);
    expect(computeClmmFeeShare({ ...accrualBase })).toBeCloseTo((100 / 20_000) * 5, 12);
  });

  it("accrues zero out of range and caps elapsed at 2× the refresh interval", () => {
    expect(
      computeClmmPaperFlatFeeAccrual({ ...accrualBase, currentPrice: 116, elapsedMs: 60_000 }),
    ).toBe(0);
    expect(
      computeClmmPaperFlatFeeAccrual({ ...accrualBase, currentPrice: 84, elapsedMs: 60_000 }),
    ).toBe(0);
    expect(
      computeClmmPaperFlatFeeAccrual({ ...accrualBase, currentPrice: 100, elapsedMs: 0 }),
    ).toBe(0);
    expect(
      computeClmmPaperFlatFeeAccrual({ ...accrualBase, currentPrice: 100, elapsedMs: 600_000 }),
    ).toBeCloseTo(
      computeClmmPaperFlatFeeAccrual({ ...accrualBase, currentPrice: 100, elapsedMs: 120_000 }),
      12,
    );
  });

  it("fails closed on unusable fee/TVL/size/window inputs", async () => {
    for (const broken of [
      { ...accrualBase, fees24hUsd: 0, currentPrice: 100, elapsedMs: 60_000 },
      { ...accrualBase, fees24hUsd: Number.NaN, currentPrice: 100, elapsedMs: 60_000 },
      { ...accrualBase, poolTvlUsd: 0, currentPrice: 100, elapsedMs: 60_000 },
      { ...accrualBase, positionSizeUsd: 0, currentPrice: 100, elapsedMs: 60_000 },
      { ...accrualBase, currentPrice: 100, elapsedMs: -1 },
      { ...accrualBase, currentPrice: 100, elapsedMs: 60_000, refreshIntervalMs: 0 },
    ]) {
      expect(computeClmmPaperFlatFeeAccrual(broken)).toBe(0);
    }
    await fc.assert(
      fc.property(
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10, max: 10, noNaN: true }),
        (fees, tvl, size, elapsed) => {
          const accrual = computeClmmPaperFlatFeeAccrual({
            fees24hUsd: fees,
            poolTvlUsd: tvl,
            positionSizeUsd: size,
            entryPrice: 100,
            lowerPrice: 85,
            upperPrice: 115,
            currentPrice: 100,
            elapsedMs: elapsed,
            refreshIntervalMs: 60_000,
          });
          expect(Number.isFinite(accrual)).toBe(true);
          expect(accrual).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: 100, seed: 403 },
    );
  });
});

describe("normalized view additive fields", () => {
  it("keeps the legacy 8-field view exactly when no measured windows are supplied", () => {
    const view = normalizeClmmPaperObservation({
      poolAddress: "P",
      priceNative: 100,
      tvlUsd: 20_000,
      fees24hUsd: 500,
      volume24hUsd: 100_000,
      feeAprPct: 50,
      poolAgeHours: 24,
      quotePriceUsd: 150,
    });
    expect(view).toEqual({
      poolAddress: "P",
      priceNative: 100,
      tvlUsd: 20_000,
      fees24hUsd: 500,
      volume24hUsd: 100_000,
      feeAprPct: 50,
      poolAgeHours: 24,
      quotePriceUsd: 150,
    });
  });

  it("carries finite stable fees and rank APR, collapsing invalid values to unknown", () => {
    const view = normalizeClmmPaperObservation({
      poolAddress: "P",
      stableDailyFeesUsd: 0,
      rankAprPct: 12.5,
    });
    expect(view.stableDailyFeesUsd).toBe(0);
    expect(view.rankAprPct).toBe(12.5);
    const invalid = normalizeClmmPaperObservation({
      poolAddress: "P",
      stableDailyFeesUsd: -1,
      rankAprPct: Number.NaN,
    });
    expect(invalid.stableDailyFeesUsd).toBeUndefined();
    expect(invalid.rankAprPct).toBeUndefined();
  });
});

describe("shared CLMM kernel legacy outputs stay pinned", () => {
  it("keeps the two-sided concentrated mark normalized at entry", () => {
    expect(
      computeClmmLpValueUsd({
        depositedUsd: 100,
        entryPrice: 100,
        lowerPrice: 85,
        upperPrice: 115,
        currentPrice: 100,
      }),
    ).toBeCloseTo(100, 10);
    expect(
      computeClmmLpValueUsd({
        depositedUsd: 100,
        entryPrice: 100,
        lowerPrice: 85,
        upperPrice: 115,
        currentPrice: 90,
      }),
    ).toBeLessThan(100);
  });

  it("pins the 5× concentration cap used by the Raydium/Orca lanes", () => {
    const narrow = computeClmmFeeShare({
      positionSizeUsd: 100,
      poolTvlUsd: 20_000,
      entryPrice: 100,
      lowerPrice: 99,
      upperPrice: 101,
    });
    expect(narrow).toBeCloseTo((100 / 20_000) * 5, 10);
    const wide = computeClmmFeeShare({
      positionSizeUsd: 100,
      poolTvlUsd: 20_000,
      entryPrice: 100,
      lowerPrice: 10,
      upperPrice: 1_000,
    });
    expect(wide).toBeCloseTo(100 / 20_000, 10);
    // REFERENCE_SPAN_PCT is the public concentration reference (2 = ±100%).
    expect(FEE_CAPTURE_REFERENCE_SPAN_PCT).toBe(2);
  });
});
