import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  activeShareEstimate,
  bandWidthPctFromBins,
  cappedConcentrationShare,
  expectedIlCapturedPerExitUsd,
  expectedNetProfitUsd,
  liveCloseCostsUsd,
  liveCloseSwapComponentUsd,
  measuredActiveShare,
  paperCloseCostsUsd,
  expectedOorExitsPerDay,
  netFeeVelocityUsd,
  netFeeVelocityUsdWithCosts,
  feeMomentumFactor,
  resolveEnterDailyFeesUsd,
  resolveModeledBaseFeeRate,
  resolvePaperAccrualShare,
  runnerNetAprPct,
  runnerNetDailyPctAfterCosts,
  runnerSignedNetVelocityUsd,
  stableDailyFeesUsd,
  valueBinsUsd,
} from "../engine/fee-capture.js";

describe("activeShareEstimate", () => {
  it("fails closed on degenerate inputs (tvl / size / bins / binStep)", () => {
    const base = {
      positionSizeUsd: 1000,
      poolTvlUsd: 1_000_000,
      rangeHalfWidthBins: 5,
      binStep: 40,
    };
    expect(activeShareEstimate({ ...base, poolTvlUsd: 0 })).toBe(0);
    expect(activeShareEstimate({ ...base, poolTvlUsd: -1 })).toBe(0);
    expect(activeShareEstimate({ ...base, positionSizeUsd: 0 })).toBe(0);
    expect(activeShareEstimate({ ...base, positionSizeUsd: -1 })).toBe(0);
    expect(activeShareEstimate({ ...base, rangeHalfWidthBins: 0 })).toBe(0);
    expect(activeShareEstimate({ ...base, rangeHalfWidthBins: -5 })).toBe(0);
    expect(activeShareEstimate({ ...base, binStep: 0 })).toBe(0);
    expect(activeShareEstimate({ ...base, binStep: -40 })).toBe(0);
    expect(activeShareEstimate({ ...base, poolTvlUsd: Number.NaN })).toBe(0);
    expect(activeShareEstimate({ ...base, positionSizeUsd: Number.POSITIVE_INFINITY })).toBe(0);
  });

  it("computes the reference-span concentration model by hand", () => {
    // Rank-time/legacy model only (#324 accrual uses the measured share):
    // spanPct = 2 * 5 * 40 * 0.0001 = 0.04 -> concentration = 2 / 0.04 = 50
    // share = (1000 / 1_000_000) * 50 = 0.05
    expect(
      activeShareEstimate({
        positionSizeUsd: 1000,
        poolTvlUsd: 1_000_000,
        rangeHalfWidthBins: 5,
        binStep: 40,
      }),
    ).toBeCloseTo(0.05, 12);
  });

  it("uses the full-range reference span as concentration 1 (share = size / tvl)", () => {
    // A range spanning exactly ±100%: bins * binStep = 1 / (2 * 0.0001) = 5000.
    const share = activeShareEstimate({
      positionSizeUsd: 1000,
      poolTvlUsd: 100_000,
      rangeHalfWidthBins: 5000,
      binStep: 100,
    });
    expect(share).toBeCloseTo(1000 / 100_000, 12);
    expect(share).toBeCloseTo(0.01, 12);
  });

  it("clamps at 1 when the position dominates the pool", () => {
    expect(
      activeShareEstimate({
        positionSizeUsd: 10_000,
        poolTvlUsd: 100,
        rangeHalfWidthBins: 5,
        binStep: 40,
      }),
    ).toBe(1);
  });

  it("never exceeds 1, even for a wide range with a huge position", () => {
    const share = activeShareEstimate({
      positionSizeUsd: 1_000_000,
      poolTvlUsd: 10_000,
      rangeHalfWidthBins: 1,
      binStep: 100,
    });
    expect(share).toBeLessThanOrEqual(1);
  });

  it("narrower ranges concentrate more (share strictly shrinks with rangeHalfWidthBins)", () => {
    // Narrow range -> smaller spanPct -> higher concentration -> larger share
    // of pool fees per dollar while in range (time-in-range downstream is the
    // de-risker for narrow churn — share must not pre-discount it).
    const narrow = activeShareEstimate({
      positionSizeUsd: 1000,
      poolTvlUsd: 1_000_000,
      rangeHalfWidthBins: 1,
      binStep: 40,
    });
    const wide = activeShareEstimate({
      positionSizeUsd: 1000,
      poolTvlUsd: 1_000_000,
      rangeHalfWidthBins: 100,
      binStep: 40,
    });
    expect(narrow).toBeGreaterThan(wide);
    // #324: the REF_SPAN=2 pin is retired — this estimate now backs only
    // rank-time gates and the legacy accrual fallback, never booked income.
  });
});

describe("netFeeVelocityUsd", () => {
  it("fails closed on degenerate inputs (fees / size / timeInRange)", () => {
    const base = {
      fees24hUsd: 1000,
      shareEstimate: 0.01,
      harvestCostUsd: 1.0,
      conversionCostPct: 0.1,
      positionSizeUsd: 1000,
      timeInRangePct: 0.9,
    };
    expect(netFeeVelocityUsd({ ...base, fees24hUsd: 0 })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, fees24hUsd: -1 })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, positionSizeUsd: 0 })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, positionSizeUsd: -1 })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, timeInRangePct: 0 })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, timeInRangePct: -0.5 })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, fees24hUsd: Number.NaN })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, shareEstimate: Number.NaN })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, conversionCostPct: Number.POSITIVE_INFINITY })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, harvestCostUsd: Number.NaN })).toBe(0);
  });

  it("applies the conversion haircut (1 - conversionCostPct)", () => {
    const base = {
      fees24hUsd: 1000,
      shareEstimate: 0.01,
      harvestCostUsd: 0,
      conversionCostPct: 0.25,
      positionSizeUsd: 1000,
      timeInRangePct: 1,
    };
    const noCost = netFeeVelocityUsd({ ...base, conversionCostPct: 0 });
    const withCost = netFeeVelocityUsd(base);
    expect(noCost).toBeCloseTo((1000 * 0.01) / 1000, 12); // 0.01
    expect(withCost).toBeCloseTo(noCost * 0.75, 12);
  });

  it("a harvest cost exceeding gross capture zeroes the result (never negative)", () => {
    // gross = 1000 * 0.01 * 1 = 10; harvest 15 > 10 -> 0, not -0.005
    expect(
      netFeeVelocityUsd({
        fees24hUsd: 1000,
        shareEstimate: 0.01,
        harvestCostUsd: 15,
        conversionCostPct: 0,
        positionSizeUsd: 1000,
        timeInRangePct: 1,
      }),
    ).toBe(0);
  });

  it("share scales the result linearly", () => {
    const base = {
      fees24hUsd: 1000,
      harvestCostUsd: 0,
      conversionCostPct: 0,
      positionSizeUsd: 1000,
      timeInRangePct: 1,
    };
    const low = netFeeVelocityUsd({ ...base, shareEstimate: 0.1 });
    const high = netFeeVelocityUsd({ ...base, shareEstimate: 0.2 });
    expect(high).toBeCloseTo(low * 2, 12);
  });

  it("clamps out-of-range fractions defensively (share / timeInRange / conversion)", () => {
    const base = {
      fees24hUsd: 1000,
      shareEstimate: 0.01,
      harvestCostUsd: 0,
      conversionCostPct: 0.1,
      positionSizeUsd: 1000,
      timeInRangePct: 0.9,
    };
    expect(netFeeVelocityUsd({ ...base, shareEstimate: 5 })).toBeCloseTo(
      netFeeVelocityUsd({ ...base, shareEstimate: 1 }),
      12,
    );
    expect(netFeeVelocityUsd({ ...base, shareEstimate: -5 })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, timeInRangePct: 2 })).toBeCloseTo(
      netFeeVelocityUsd({ ...base, timeInRangePct: 1 }),
      12,
    );
    expect(netFeeVelocityUsd({ ...base, conversionCostPct: 1.5 })).toBe(0);
    expect(netFeeVelocityUsd({ ...base, conversionCostPct: -0.5 })).toBeCloseTo(
      netFeeVelocityUsd({ ...base, conversionCostPct: 0 }),
      12,
    );
  });

  it("computes a hand-verified worked example", () => {
    // gross = 1000 * 0.01 * 0.9 = 9
    // net   = 9 * (1 - 0.1) - 1 = 7.1
    // per $ = 7.1 / 1000 = 0.0071
    expect(
      netFeeVelocityUsd({
        fees24hUsd: 1000,
        shareEstimate: 0.01,
        harvestCostUsd: 1.0,
        conversionCostPct: 0.1,
        positionSizeUsd: 1000,
        timeInRangePct: 0.9,
      }),
    ).toBeCloseTo(0.0071, 10);
  });
});

describe("runnerNetAprPct", () => {
  it("preserves pool APR for a proportional position instead of applying its TVL share twice", () => {
    for (const poolTvlUsd of [100_000, 1_000_000]) {
      expect(
        runnerNetAprPct({
          grossAprPct: 500,
          poolTvlUsd,
          shareEstimate: 20 / poolTvlUsd,
          positionSizeUsd: 20,
          harvestCostUsd: 0,
          conversionCostPct: 0,
          timeInRangePct: 1,
        }),
      ).toBeCloseTo(500, 10);
    }
  });

  it("fails closed on degenerate inputs (grossAprPct / size / timeInRange)", () => {
    const base = {
      grossAprPct: 200,
      poolTvlUsd: 500_000,
      shareEstimate: 0.02,
      harvestCostUsd: 0.5,
      conversionCostPct: 0.05,
      positionSizeUsd: 10_000,
      timeInRangePct: 1,
    };
    expect(runnerNetAprPct({ ...base, grossAprPct: 0 })).toBe(0);
    expect(runnerNetAprPct({ ...base, grossAprPct: -50 })).toBe(0);
    expect(runnerNetAprPct({ ...base, positionSizeUsd: 0 })).toBe(0);
    expect(runnerNetAprPct({ ...base, timeInRangePct: 0 })).toBe(0);
    expect(runnerNetAprPct({ ...base, grossAprPct: Number.NaN })).toBe(0);
    expect(runnerNetAprPct({ ...base, shareEstimate: Number.NaN })).toBe(0);
    expect(runnerNetAprPct({ ...base, poolTvlUsd: Number.NaN })).toBe(0);
    expect(runnerNetAprPct({ ...base, poolTvlUsd: 0 })).toBe(0);
  });

  it("matches netFeeVelocityUsd annualized (same floored math)", () => {
    const params = {
      grossAprPct: 200,
      poolTvlUsd: 500_000,
      shareEstimate: 0.02,
      harvestCostUsd: 0.5,
      conversionCostPct: 0.05,
      positionSizeUsd: 10_000,
      timeInRangePct: 1,
    };
    const dailyPerDollar = netFeeVelocityUsd({
      fees24hUsd: (params.poolTvlUsd * 200) / 100 / 365,
      shareEstimate: params.shareEstimate,
      harvestCostUsd: params.harvestCostUsd,
      conversionCostPct: params.conversionCostPct,
      positionSizeUsd: params.positionSizeUsd,
      timeInRangePct: params.timeInRangePct,
    });
    expect(runnerNetAprPct(params)).toBeCloseTo(dailyPerDollar * 365 * 100, 10);
  });

  it("computes a hand-verified worked example", () => {
    // Pool daily fees = 500_000 * 2 / 365; 2% belongs to the position.
    // Annual position fees = 20_000 * 0.95 - 0.5 * 365 = 18,817.5.
    // APR = 18,817.5 / 10,000 * 100 = 188.175%.
    expect(
      runnerNetAprPct({
        grossAprPct: 200,
        poolTvlUsd: 500_000,
        shareEstimate: 0.02,
        harvestCostUsd: 0.5,
        conversionCostPct: 0.05,
        positionSizeUsd: 10_000,
        timeInRangePct: 1,
      }),
    ).toBeCloseTo(188.175, 10);
  });

  it("keeps net APR below gross APR (the consistency sanity property)", () => {
    const apr = runnerNetAprPct({
      grossAprPct: 500,
      poolTvlUsd: 20_000,
      shareEstimate: 0.5,
      harvestCostUsd: 0.1,
      conversionCostPct: 0.1,
      positionSizeUsd: 10_000,
      timeInRangePct: 0.8,
    });
    expect(apr).toBeGreaterThanOrEqual(0);
    expect(apr).toBeLessThanOrEqual(500);
  });

  it("scales linearly with grossAprPct when costs are zero (anchor-only input)", () => {
    const base = {
      grossAprPct: 100,
      poolTvlUsd: 10_000,
      shareEstimate: 1,
      harvestCostUsd: 0,
      conversionCostPct: 0,
      positionSizeUsd: 10_000,
      timeInRangePct: 1,
    };
    expect(runnerNetAprPct({ ...base, grossAprPct: 200 })).toBeCloseTo(
      runnerNetAprPct(base) * 2,
      10,
    );
  });
});

describe("pipeline", () => {
  it("composes activeShareEstimate into netFeeVelocityUsd (a share from rank-time inputs)", () => {
    // share = (5000 / 500_000) * 50 = 0.5 (halfWidth 5 @ binStep 40 concentrates 50x)
    const share = activeShareEstimate({
      positionSizeUsd: 5000,
      poolTvlUsd: 500_000,
      rangeHalfWidthBins: 5,
      binStep: 40,
    });
    expect(share).toBeCloseTo(0.5, 12);
    const velocity = netFeeVelocityUsd({
      fees24hUsd: 1200,
      shareEstimate: share,
      harvestCostUsd: 0.05,
      conversionCostPct: 0.05,
      positionSizeUsd: 5000,
      timeInRangePct: 0.95,
    });
    // gross = 1200 * 0.5 * 0.95 = 570; net = 570 * 0.95 - 0.05 = 541.45; /5000
    expect(velocity).toBeCloseTo(541.45 / 5000, 12);
    expect(velocity).toBeGreaterThan(0);
  });

  it("ranks by NET velocity per dollar, not raw gross (harvest cost is the tie-breaker)", () => {
    const base = {
      fees24hUsd: 1000,
      shareEstimate: 0.01,
      conversionCostPct: 0,
      positionSizeUsd: 5000,
      timeInRangePct: 1,
    };
    // Same gross (10 USD/day attributed), but harvest costs differ.
    const cheapHarvest = netFeeVelocityUsd({ ...base, harvestCostUsd: 1 });
    const breakEven = netFeeVelocityUsd({ ...base, harvestCostUsd: 10 }); // harvest == gross -> 0
    const costlyHarvest = netFeeVelocityUsd({ ...base, harvestCostUsd: 15 }); // harvest > gross -> 0

    expect(cheapHarvest).toBeCloseTo((10 - 1) / 5000, 12);
    expect(breakEven).toBe(0);
    expect(costlyHarvest).toBe(0);
    expect(cheapHarvest).toBeGreaterThan(costlyHarvest);
  });
});

describe("runner churn / IL / swap cost model (no-bleed gate)", () => {
  it("bandWidthPctFromBins: 2×halfWidth×binStep, 0 on invalid inputs", () => {
    expect(bandWidthPctFromBins(5, 40)).toBeCloseTo(2 * 5 * 40 * 0.0001, 12);
    expect(bandWidthPctFromBins(0, 40)).toBe(0);
    expect(bandWidthPctFromBins(5, 0)).toBe(0);
    expect(bandWidthPctFromBins(-3, 40)).toBe(0);
  });

  it("expectedOorExitsPerDay: grows with volatility, shrinks with wider band, bounded by cadence, floored", () => {
    const base = { rangeHalfWidthBins: 5, binStep: 40, volatilityStddev: 10, maxExitsPerDay: 200 };
    const low = expectedOorExitsPerDay(base);
    const high = expectedOorExitsPerDay({ ...base, volatilityStddev: 40 });
    expect(high).toBeGreaterThan(low);
    const wide = expectedOorExitsPerDay({ ...base, rangeHalfWidthBins: 50 });
    expect(low).toBeGreaterThan(wide);
    // Cadence cap respected.
    const capped = expectedOorExitsPerDay({ ...base, maxExitsPerDay: low - 1 });
    expect(capped).toBeLessThanOrEqual(low - 1);
    // Flat pool hits the floor, never zero.
    expect(expectedOorExitsPerDay({ ...base, volatilityStddev: 0.0001 })).toBeGreaterThan(0);
    // Fail closed on invalid inputs.
    expect(expectedOorExitsPerDay({ ...base, binStep: 0 })).toBe(0);
    expect(expectedOorExitsPerDay({ ...base, volatilityStddev: Number.NaN })).toBe(0);
  });

  it("expectedIlCapturedPerExitUsd: 0 on invalid, grows with band width and size", () => {
    expect(expectedIlCapturedPerExitUsd(1000, 0, 40)).toBe(0);
    expect(expectedIlCapturedPerExitUsd(0, 5, 40)).toBe(0);
    const narrow = expectedIlCapturedPerExitUsd(1000, 5, 40);
    const wide = expectedIlCapturedPerExitUsd(1000, 20, 40);
    expect(wide).toBeGreaterThan(narrow);
    expect(wide).toBeGreaterThan(0);
    expect(wide).toBeLessThan(1000); // a real LP position can't lose more than its size
  });

  it("netFeeVelocityUsdWithCosts: a bleeding runner returns 0 (churn cost > gross capture)", () => {
    const bleed = netFeeVelocityUsdWithCosts({
      fees24hUsd: 1000,
      poolTvlUsd: 5000,
      positionSizeUsd: 1000,
      rangeHalfWidthBins: 2,
      binStep: 20,
      volatilityStddev: 50, // violent whipsaw -> heavy churn
      swapCostPct: 0.005,
      harvestCostUsd: 0.5,
      timeInRangePct: 1,
      maxExitsPerDay: 200,
    });
    expect(bleed).toBe(0); // floored, never negative
  });

  it("netFeeVelocityUsdWithCosts: a healthy runner clears a positive net velocity", () => {
    const healthy = netFeeVelocityUsdWithCosts({
      fees24hUsd: 50000,
      poolTvlUsd: 100000,
      positionSizeUsd: 1000,
      rangeHalfWidthBins: 50,
      binStep: 20,
      volatilityStddev: 5,
      swapCostPct: 0.001,
      harvestCostUsd: 0.1,
      timeInRangePct: 0.9,
      maxExitsPerDay: 200,
    });
    expect(healthy).toBeGreaterThan(0);
    expect(
      runnerNetDailyPctAfterCosts({
        fees24hUsd: 50000,
        poolTvlUsd: 100000,
        positionSizeUsd: 1000,
        rangeHalfWidthBins: 50,
        binStep: 20,
        volatilityStddev: 5,
        swapCostPct: 0.001,
        harvestCostUsd: 0.1,
        timeInRangePct: 0.9,
        maxExitsPerDay: 200,
      }),
    ).toBeGreaterThan(1); // clears the default floor of 1%/day
  });

  it("netFeeVelocityUsdWithCosts: fails closed (0) on non-positive fees or size", () => {
    const base = {
      fees24hUsd: 1,
      poolTvlUsd: 100000,
      positionSizeUsd: 1000,
      rangeHalfWidthBins: 50,
      binStep: 20,
      volatilityStddev: 5,
      swapCostPct: 0.001,
      harvestCostUsd: 0.1,
      timeInRangePct: 0.9,
      maxExitsPerDay: 200,
    };
    expect(netFeeVelocityUsdWithCosts({ ...base, fees24hUsd: 0 })).toBe(0);
    expect(netFeeVelocityUsdWithCosts({ ...base, positionSizeUsd: 0 })).toBe(0);
    expect(netFeeVelocityUsdWithCosts({ ...base, fees24hUsd: Number.NaN })).toBe(0);
  });

  it("runnerSignedNetVelocityUsd: unfloored signed carrier (negative when costs exceed gross, zero fees valid)", () => {
    const base = {
      fees24hUsd: 1_000,
      poolTvlUsd: 5_000,
      positionSizeUsd: 1_000,
      rangeHalfWidthBins: 2,
      binStep: 20,
      volatilityStddev: 50,
      swapCostPct: 0.005,
      harvestCostUsd: 0.5,
      timeInRangePct: 1,
      maxExitsPerDay: 200,
    };
    const bleed = runnerSignedNetVelocityUsd(base);
    expect(bleed).not.toBeNull();
    expect(bleed!).toBeLessThan(0);
    expect(netFeeVelocityUsdWithCosts(base)).toBe(0);
    // A measured zero fee print is valid input: with costs it prices negative.
    const zeroFees = runnerSignedNetVelocityUsd({ ...base, fees24hUsd: 0 });
    expect(zeroFees).not.toBeNull();
    expect(zeroFees!).toBeLessThan(0);
    expect(netFeeVelocityUsdWithCosts({ ...base, fees24hUsd: 0 })).toBe(0);
  });

  it("runnerSignedNetVelocityUsd: fails closed (null) on invalid/non-finite inputs", () => {
    const base = {
      fees24hUsd: 1_000,
      poolTvlUsd: 100_000,
      positionSizeUsd: 1_000,
      rangeHalfWidthBins: 20,
      binStep: 10,
      volatilityStddev: 5,
      swapCostPct: 0.005,
      harvestCostUsd: 0.1,
      conversionCostPct: 0.05,
      timeInRangePct: 0.9,
      maxExitsPerDay: 200,
    };
    expect(runnerSignedNetVelocityUsd({ ...base, poolTvlUsd: 0 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, poolTvlUsd: -1 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, positionSizeUsd: 0 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, rangeHalfWidthBins: 0 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, rangeHalfWidthBins: -1 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, binStep: 0 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, timeInRangePct: 0 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, timeInRangePct: -0.1 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, timeInRangePct: Number.NaN })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, fees24hUsd: -1 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, fees24hUsd: Number.NaN })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, harvestCostUsd: -1 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, swapCostPct: -0.01 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, conversionCostPct: -0.01 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, volatilityStddev: -1 })).toBeNull();
    expect(runnerSignedNetVelocityUsd({ ...base, maxExitsPerDay: Number.NaN })).toBeNull();
  });

  it("property: netFeeVelocityUsdWithCosts is exactly the 0-floored signed velocity across valid inputs", async () => {
    const positive = fc.double({ min: 1e-6, max: 1_000_000, noNaN: true, noDefaultInfinity: true });
    const nonNegative = fc.double({
      min: 0,
      max: 1_000_000,
      noNaN: true,
      noDefaultInfinity: true,
    });
    const fraction = fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true });
    const paramsArb = fc.record({
      fees24hUsd: nonNegative,
      poolTvlUsd: positive,
      positionSizeUsd: positive,
      rangeHalfWidthBins: fc.double({ min: 1e-6, max: 500, noNaN: true, noDefaultInfinity: true }),
      binStep: fc.integer({ min: 1, max: 200 }),
      volatilityStddev: fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }),
      swapCostPct: fraction,
      harvestCostUsd: nonNegative,
      conversionCostPct: fraction,
      timeInRangePct: fc.double({
        min: 1e-6,
        max: 1,
        noNaN: true,
        noDefaultInfinity: true,
      }),
      maxExitsPerDay: fc.integer({ min: 1, max: 2_000 }),
    });
    await fc.assert(
      fc.property(paramsArb, (params) => {
        const signed = runnerSignedNetVelocityUsd(params);
        expect(signed).not.toBeNull();
        expect(Number.isFinite(signed!)).toBe(true);
        expect(netFeeVelocityUsdWithCosts(params)).toBe(signed === null ? 0 : Math.max(signed, 0));
      }),
      { numRuns: 300 },
    );
  });

  it("property: higher fees or lower costs never turn a non-bleed into a bleed and are monotone", async () => {
    const positive = fc.double({ min: 1e-6, max: 100_000, noNaN: true, noDefaultInfinity: true });
    const nonNegative = fc.double({ min: 0, max: 100_000, noNaN: true, noDefaultInfinity: true });
    const fraction = fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true });
    const paramsArb = fc.record({
      fees24hUsd: nonNegative,
      poolTvlUsd: positive,
      positionSizeUsd: positive,
      rangeHalfWidthBins: fc.double({ min: 1e-6, max: 500, noNaN: true, noDefaultInfinity: true }),
      binStep: fc.integer({ min: 1, max: 200 }),
      volatilityStddev: fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }),
      swapCostPct: fraction,
      harvestCostUsd: nonNegative,
      conversionCostPct: fraction,
      timeInRangePct: fc.double({
        min: 1e-6,
        max: 1,
        noNaN: true,
        noDefaultInfinity: true,
      }),
      maxExitsPerDay: fc.integer({ min: 1, max: 2_000 }),
    });
    const EPS = 1e-9;
    await fc.assert(
      fc.property(
        paramsArb,
        positive,
        fraction,
        fraction,
        fraction,
        (params, feeDelta, harvestScale, swapScale, conversionScale) => {
          const baseSigned = runnerSignedNetVelocityUsd(params);
          expect(baseSigned).not.toBeNull();
          const baseBleed = baseSigned !== null && baseSigned < 0;
          const higherFees = runnerSignedNetVelocityUsd({
            ...params,
            fees24hUsd: params.fees24hUsd + feeDelta,
          });
          const lowerHarvest = runnerSignedNetVelocityUsd({
            ...params,
            harvestCostUsd: params.harvestCostUsd * harvestScale,
          });
          const lowerSwap = runnerSignedNetVelocityUsd({
            ...params,
            swapCostPct: params.swapCostPct * swapScale,
          });
          const lowerConversion = runnerSignedNetVelocityUsd({
            ...params,
            conversionCostPct: params.conversionCostPct * conversionScale,
          });
          for (const improved of [higherFees, lowerHarvest, lowerSwap, lowerConversion]) {
            expect(improved).not.toBeNull();
            expect(improved!).toBeGreaterThanOrEqual(baseSigned! - EPS);
            // Bleed status is monotone: a non-bleed cannot become a bleed.
            if (!baseBleed) expect(improved! < 0).toBe(false);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("stableDailyFeesUsd", () => {
  it("takes the minimum across windows (a lone 1h spike cannot pass)", () => {
    // tvl 100k: 1h 2%/h → 48k/day, 12h 0.1%/12h → 200/day, 24h 0.3%/day → 300/day.
    expect(stableDailyFeesUsd({ "1h": 2, "12h": 0.1, "24h": 0.3 }, 100_000)).toBeCloseTo(200, 10);
  });

  it("normalizes sub-day windows to daily dollars", () => {
    // 30m 0.05% → 0.05/100 × 10k × 48 = 240/day.
    expect(stableDailyFeesUsd({ "30m": 0.05 }, 10_000)).toBeCloseTo(240, 10);
  });

  it("fails open (null) when no window is usable", () => {
    expect(stableDailyFeesUsd(null, 100_000)).toBeNull();
    expect(stableDailyFeesUsd(undefined, 100_000)).toBeNull();
    expect(stableDailyFeesUsd({}, 100_000)).toBeNull();
    expect(stableDailyFeesUsd({ "1h": Number.NaN }, 100_000)).toBeNull();
    expect(stableDailyFeesUsd({ "1h": -1 }, 100_000)).toBeNull();
    expect(stableDailyFeesUsd({ "24h": 0.3 }, 0)).toBeNull();
  });
});

describe("valueBinsUsd (#324)", () => {
  it("values atomic reserves per leg (decimals + price)", () => {
    // X: 2_000_000_000 atomic / 10^9 = 2 tokens × $100 = $200
    // Y: 500_000_000 atomic / 10^6 = 500 tokens × $1 = $500 → bin = $700
    const valued = valueBinsUsd({
      bins: [{ binId: 5000, reserveX: 2_000_000_000n, reserveY: 500_000_000n }],
      tokenXPriceUsd: 100,
      tokenYPriceUsd: 1,
      tokenXDecimals: 9,
      tokenYDecimals: 6,
    });
    expect(valued).toHaveLength(1);
    expect(valued![0]!.usd).toBeCloseTo(700, 10);
  });

  it("returns null when a price or decimals are unavailable (never fabricates)", () => {
    const bins = [{ binId: 5000, reserveX: 1n, reserveY: 1n }];
    expect(
      valueBinsUsd({
        bins,
        tokenXPriceUsd: null,
        tokenYPriceUsd: 1,
        tokenXDecimals: 9,
        tokenYDecimals: 6,
      }),
    ).toBeNull();
    expect(
      valueBinsUsd({
        bins,
        tokenXPriceUsd: 100,
        tokenYPriceUsd: 1,
        tokenXDecimals: null,
        tokenYDecimals: 6,
      }),
    ).toBeNull();
    expect(
      valueBinsUsd({
        bins,
        tokenXPriceUsd: 0,
        tokenYPriceUsd: 1,
        tokenXDecimals: 9,
        tokenYDecimals: 6,
      }),
    ).toBeNull();
  });
});

describe("measuredActiveShare (#324)", () => {
  it("position per-bin = active-bin pool per-bin → share 0.5 (hand-derived)", () => {
    // Single-bin range: positionPerBin = 100/1 = 100; active bin holds $100.
    // share = 100 / (100 + 100) = 0.5.
    const m = measuredActiveShare({
      positionSizeUsd: 100,
      lowerBinId: 5000,
      upperBinId: 5000,
      activeBinId: 5000,
      valuedBins: [{ binId: 5000, usd: 100 }],
    });
    expect(m).not.toBeNull();
    expect(m!.share).toBeCloseTo(0.5, 12);
    expect(m!.poolPerBinSource).toBe("active-bin");
  });

  it("asymmetric case: position $100/bin vs pool $300/bin → share 0.25", () => {
    // share = 100 / (100 + 300) = 0.25 (a swapped numerator would give 0.75).
    const m = measuredActiveShare({
      positionSizeUsd: 100,
      lowerBinId: 5000,
      upperBinId: 5000,
      activeBinId: 5000,
      valuedBins: [{ binId: 5000, usd: 300 }],
    });
    expect(m!.share).toBeCloseTo(0.25, 12);
  });

  it("tiny position in deep bins → small share", () => {
    // $10 over 41 bins → 10/41 ≈ 0.2439/bin; active bin $10,000.
    // share = 0.2439 / (0.2439 + 10000) ≈ 2.44e-5.
    const m = measuredActiveShare({
      positionSizeUsd: 10,
      lowerBinId: 4980,
      upperBinId: 5020,
      activeBinId: 5000,
      valuedBins: [{ binId: 5000, usd: 10_000 }],
    });
    expect(m!.positionPerBinUsd).toBeCloseTo(10 / 41, 12);
    expect(m!.share).toBeCloseTo(10 / 41 / (10 / 41 + 10_000), 12);
    expect(m!.share).toBeLessThan(0.0001);
  });

  it("active bin not fetched → range-mean pool per-bin", () => {
    // Position $400 over 2 bins → 200/bin. Active bin present ($300):
    // share = 200 / (200 + 300) = 0.4; rangeBinsUsd = 100 + 300 = 400.
    const m = measuredActiveShare({
      positionSizeUsd: 400,
      lowerBinId: 5000,
      upperBinId: 5001,
      activeBinId: 5001,
      valuedBins: [
        { binId: 5000, usd: 100 },
        { binId: 5001, usd: 300 },
      ],
    });
    expect(m!.share).toBeCloseTo(0.4, 12);
    expect(m!.rangeBinsUsd).toBeCloseTo(400, 12);
    const ranged = measuredActiveShare({
      positionSizeUsd: 400,
      lowerBinId: 5000,
      upperBinId: 5001,
      activeBinId: 5001,
      valuedBins: [{ binId: 5000, usd: 100 }],
    });
    // Only bin 5000 fetched → range-mean = 100; share = 200/300.
    expect(ranged!.poolPerBinSource).toBe("range-mean");
    expect(ranged!.share).toBeCloseTo(200 / 300, 12);
  });

  it("no bins in range → null (caller falls back)", () => {
    expect(
      measuredActiveShare({
        positionSizeUsd: 100,
        lowerBinId: 5000,
        upperBinId: 5010,
        activeBinId: 5005,
        valuedBins: [{ binId: 6000, usd: 100 }],
      }),
    ).toBeNull();
    expect(
      measuredActiveShare({
        positionSizeUsd: 100,
        lowerBinId: 5000,
        upperBinId: 5010,
        activeBinId: 5005,
        valuedBins: [],
      }),
    ).toBeNull();
  });

  it("fetched active bin with zero reserves → position alone → share 1", () => {
    const m = measuredActiveShare({
      positionSizeUsd: 100,
      lowerBinId: 5000,
      upperBinId: 5000,
      activeBinId: 5000,
      valuedBins: [{ binId: 5000, usd: 0 }],
    });
    expect(m!.share).toBe(1);
  });
});

describe("resolvePaperAccrualShare fallback chain (#324)", () => {
  const base = {
    fees24hUsd: 300,
    tvlUsd: 1_000_000,
    positionSizeUsd: 1000,
    lowerBinId: 4995,
    upperBinId: 5005,
    activeBinId: 5000,
    rangeHalfWidthBins: 5,
    binStep: 40,
  };

  it("measured tier: valued bins win over stable + legacy inputs", () => {
    // Position per-bin = 1000/11 ≈ 90.9; active bin $90.9 → share 0.5.
    // P2 fidelity: with multi-window stable fees available the conservative
    // min(raw24h=300, stable=120) basis wins over the raw spike print.
    const r = resolvePaperAccrualShare({
      ...base,
      stableDailyFeesUsd: 120,
      valuedBins: [{ binId: 5000, usd: 1000 / 11 }],
    });
    expect(r.source).toBe("measured");
    expect(r.share).toBeCloseTo(0.5, 12);
    expect(r.baseFeesUsd).toBe(120);
    expect(r.poolPerBinUsd).toBeCloseTo(1000 / 11, 12);
  });

  it("measured tier: raw 24h print is used only when stable multi-window is unavailable", () => {
    const r = resolvePaperAccrualShare({
      ...base,
      stableDailyFeesUsd: null,
      valuedBins: [{ binId: 5000, usd: 1000 / 11 }],
    });
    expect(r.source).toBe("measured");
    expect(r.baseFeesUsd).toBe(300);
  });

  it("stable-capped tier: concentration capped at 5 on the stable base", () => {
    // Uncapped: span = 2×5×40×0.0001 = 0.04 → conc = 2/0.04 = 50.
    // Capped: share = (1000/1e6) × 5 = 0.005. Base = stable 120 (not 300).
    const r = resolvePaperAccrualShare({ ...base, stableDailyFeesUsd: 120, valuedBins: null });
    expect(r.source).toBe("stable-capped");
    expect(r.share).toBeCloseTo(0.005, 12);
    expect(r.baseFeesUsd).toBe(120);
    expect(r.concentration).toBeCloseTo(50, 12);
    // cappedConcentrationShare direct: same hand arithmetic.
    expect(
      cappedConcentrationShare({
        positionSizeUsd: 1000,
        poolTvlUsd: 1_000_000,
        rangeHalfWidthBins: 5,
        binStep: 40,
      }),
    ).toBeCloseTo(0.005, 12);
  });

  it("legacy tier unchanged when bins and stable fees are both unavailable", () => {
    // share = (1000/1e6) × 50 = 0.05 on the trailing-24h base (pre-#324 path).
    const r = resolvePaperAccrualShare({ ...base, stableDailyFeesUsd: null, valuedBins: null });
    expect(r.source).toBe("legacy");
    expect(r.share).toBeCloseTo(0.05, 12);
    expect(r.baseFeesUsd).toBe(300);
  });

  it("out of range → share 0 on every tier", () => {
    const r = resolvePaperAccrualShare({
      ...base,
      activeBinId: 6000,
      stableDailyFeesUsd: 120,
      valuedBins: [{ binId: 6000, usd: 100 }],
    });
    expect(r.share).toBe(0);
  });

  it("stable tier without range info → flat slice on the stable base", () => {
    const r = resolvePaperAccrualShare({
      fees24hUsd: 300,
      stableDailyFeesUsd: 120,
      tvlUsd: 100_000,
      positionSizeUsd: 800,
      lowerBinId: 4980,
      upperBinId: 5020,
      activeBinId: 5000,
      valuedBins: null,
    });
    expect(r.source).toBe("stable-capped");
    expect(r.share).toBeCloseTo(0.008, 12);
    expect(r.baseFeesUsd).toBe(120);
  });
});

describe("feeMomentumFactor", () => {
  it("boosts a rising pool (1h daily-normalized above the 24h baseline)", () => {
    // 1h 0.2%/h → 4.8%/day vs 24h 2%/day → ratio 2.4 → clamped 1.8.
    expect(feeMomentumFactor({ "1h": 0.2, "24h": 2 })).toBeCloseTo(1.8, 10);
  });

  it("penalizes a cooling pool (recent below baseline), floored at 0.6", () => {
    // 1h 0.01%/h → 0.24%/day vs 24h 3%/day → ratio 0.08 → clamped 0.6.
    expect(feeMomentumFactor({ "1h": 0.01, "24h": 3 })).toBeCloseTo(0.6, 10);
    // Steady production → exactly 1.
    expect(feeMomentumFactor({ "1h": 0.125, "24h": 3 })).toBeCloseTo(1, 10);
  });

  it("falls back to 30m recent / 12h baseline", () => {
    // 30m 0.1% → 4.8%/day vs 12h 1%/12h → 2%/day → ratio 2.4 → 1.8.
    expect(feeMomentumFactor({ "30m": 0.1, "12h": 1 })).toBeCloseTo(1.8, 10);
  });

  it("is neutral (1) when windows are absent or unusable", () => {
    expect(feeMomentumFactor(null)).toBe(1);
    expect(feeMomentumFactor(undefined)).toBe(1);
    expect(feeMomentumFactor({})).toBe(1);
    expect(feeMomentumFactor({ "1h": 0.2 })).toBe(1);
    expect(feeMomentumFactor({ "24h": 2 })).toBe(1);
    expect(feeMomentumFactor({ "1h": Number.NaN, "24h": 2 })).toBe(1);
    expect(feeMomentumFactor({ "1h": 0.2, "24h": 0 })).toBe(1);
  });
});

describe("expectedNetProfitUsd", () => {
  const base = {
    dailyFeesUsd: 300,
    positionSizeUsd: 100,
    poolTvlUsd: 100_000,
    rangeHalfWidthBins: 20,
    binStep: 20,
    volatilityStddev: 2,
    swapCostPct: 0.005,
    harvestCostUsd: 0.01,
    conversionCostPct: 0.05,
    holdingDays: 1,
    txCostUsd: 0.005,
    timeInRangePct: 1,
  };

  it("is positive for a healthy pool and negative below cost coverage", () => {
    expect(expectedNetProfitUsd(base)).toBeGreaterThan(0);
    // A $1 position over a 4h holding horizon cannot amortize the round trip.
    expect(
      expectedNetProfitUsd({ ...base, positionSizeUsd: 1, holdingDays: 1 / 6 }),
    ).toBeLessThanOrEqual(0);
  });

  it("charges the round trip explicitly (bigger tx cost lowers profit)", () => {
    const cheap = expectedNetProfitUsd(base);
    const pricey = expectedNetProfitUsd({ ...base, txCostUsd: 1 });
    expect(cheap).not.toBeNull();
    expect(pricey).toBeCloseTo(cheap! - 2 * (1 - 0.005), 10);
  });

  it("returns null (unknown) on invalid inputs — never a fabricated zero", () => {
    expect(expectedNetProfitUsd({ ...base, dailyFeesUsd: -1 })).toBeNull();
    expect(expectedNetProfitUsd({ ...base, dailyFeesUsd: Number.NaN })).toBeNull();
    expect(expectedNetProfitUsd({ ...base, positionSizeUsd: 0 })).toBeNull();
    expect(expectedNetProfitUsd({ ...base, holdingDays: 0 })).toBeNull();
    expect(expectedNetProfitUsd({ ...base, swapCostPct: Number.NaN })).toBeNull();
    expect(expectedNetProfitUsd({ ...base, timeInRangePct: Number.NaN })).toBeNull();
  });

  it("prices a measured zero as negative (round trip uncovered) — rejects", () => {
    expect(expectedNetProfitUsd({ ...base, dailyFeesUsd: 0 })).toBeLessThan(0);
  });

  it("charges swap cost once (explicit round trip only — no OOR churn swap double-charge)", () => {
    // Volatility 2 keeps the churn model above its 0.5-exits/day floor, so
    // the old velocity path also deducted 2 × swapCostPct per churn exit.
    const zeroSwap = expectedNetProfitUsd({ ...base, swapCostPct: 0 });
    const charged = expectedNetProfitUsd(base);
    expect(zeroSwap).not.toBeNull();
    expect(charged).not.toBeNull();
    // Explicit round trip charges exactly 2 × swapCostPct × size once,
    // independent of holding period; churn swaps are not charged twice.
    const expectedDelta = 2 * base.swapCostPct * base.positionSizeUsd;
    expect(zeroSwap! - charged!).toBeCloseTo(expectedDelta, 10);
    const longerHold = expectedNetProfitUsd({ ...base, holdingDays: 2 });
    const longerZero = expectedNetProfitUsd({
      ...base,
      holdingDays: 2,
      swapCostPct: 0,
    });
    expect(longerZero! - longerHold!).toBeCloseTo(expectedDelta, 10);
  });
});

describe("resolveEnterDailyFeesUsd", () => {
  it("uses all six Data API fee windows (30m/2h/4h are no longer dropped)", () => {
    // tvl 100k: 30m 0.005%/30m × 48 = 0.24%/day → $240/day is the minimum.
    expect(
      resolveEnterDailyFeesUsd(
        {
          feeTvlRatio30m: 0.005,
          feeTvlRatio1h: 5,
          feeTvlRatio2h: 0.05,
          feeTvlRatio4h: 50,
          feeTvlRatio12h: 5,
          feeTvlRatio24h: 5,
        },
        100_000,
        "datapi",
        300,
      ),
    ).toBeCloseTo(240, 10);
    // 2h and 4h windows alone can also be the binding minimum.
    expect(
      resolveEnterDailyFeesUsd({ feeTvlRatio2h: 0.01, feeTvlRatio24h: 5 }, 100_000, "datapi", 300),
    ).toBeCloseTo(120, 10);
    expect(
      resolveEnterDailyFeesUsd({ feeTvlRatio4h: 0.01, feeTvlRatio24h: 5 }, 100_000, "datapi", 300),
    ).toBeCloseTo(60, 10);
  });

  it("falls back to datapi fees24h when no window is usable; non-datapi stays null", () => {
    expect(
      resolveEnterDailyFeesUsd(
        { feeTvlRatio30m: null, feeTvlRatio2h: null, feeTvlRatio4h: null },
        100_000,
        "datapi",
        300,
      ),
    ).toBe(300);
    expect(resolveEnterDailyFeesUsd(null, 100_000, "heuristic", 300)).toBeNull();
  });
});

describe("paperCloseCostsUsd", () => {
  const base = {
    positionSizeUsd: 1000,
    ageDays: 2,
    cumulativeGrossFeesUsd: 25,
    swapCostPct: 0.005,
    harvestCostUsd: 0.01,
    conversionCostPct: 0.05,
    txCostUsd: 0.005,
  };

  it("sums round trip, harvest over age, and conversion on gross fees", () => {
    // 2×0.005×1000 + 2×0.005 = 10.01 round trip; 0.01×2 harvest; 0.05×25 conversion.
    expect(paperCloseCostsUsd(base)).toBeCloseTo(10.01 + 0.02 + 1.25, 10);
  });

  it("charges the full load even when fees are zero (nothing disappears)", () => {
    expect(paperCloseCostsUsd({ ...base, cumulativeGrossFeesUsd: 0, ageDays: 0 })).toBeCloseTo(
      10.01,
      10,
    );
  });

  it("floors at zero and fails closed on unmeasurable size", () => {
    expect(paperCloseCostsUsd({ ...base, positionSizeUsd: 0 })).toBe(0);
    expect(paperCloseCostsUsd({ ...base, positionSizeUsd: -5 })).toBe(0);
  });
});

describe("liveCloseCostsUsd", () => {
  const base = {
    positionSizeUsd: 1000,
    ageDays: 2,
    swapCostPct: 0.005,
    harvestCostUsd: 0.01,
    txCostUsd: 0.005,
  };

  it("debits one exit-swap leg plus entry/exit gas and claim txs", () => {
    // 0.005×1000 exit swap + 2×0.005 gas + 0.01×2 claims.
    expect(liveCloseCostsUsd(base)).toBeCloseTo(5 + 0.01 + 0.02, 10);
  });

  it("omits the swap leg when the proceeds are already post-swap", () => {
    expect(liveCloseCostsUsd({ ...base, swapCostPct: 0 })).toBeCloseTo(0.03, 10);
  });

  it("never charges the paper conversion haircut (live fees are not converted at close)", () => {
    // The paper model charges 5% of gross fees; live carries no conversion leg.
    expect(liveCloseCostsUsd(base)).toBeLessThan(
      paperCloseCostsUsd({
        ...base,
        cumulativeGrossFeesUsd: 100,
        conversionCostPct: 0.05,
      }),
    );
  });

  it("floors at zero and fails closed on unmeasurable size", () => {
    expect(liveCloseCostsUsd({ ...base, positionSizeUsd: 0 })).toBe(0);
    expect(liveCloseCostsUsd({ ...base, positionSizeUsd: -5 })).toBe(0);
  });

  it("ignores non-finite knobs instead of producing NaN", () => {
    expect(
      liveCloseCostsUsd({ ...base, swapCostPct: Number.NaN, harvestCostUsd: Number.NaN }),
    ).toBeCloseTo(0.01, 10);
  });

  it("debits the ACTUAL swap cost when a receipt exists, replacing the model", () => {
    // Actual $12.50 receipt vs modeled $5: total = 12.50 + gas + claims.
    expect(liveCloseCostsUsd({ ...base, actualSwapCostUsd: 12.5 })).toBeCloseTo(12.53, 10);
    expect(liveCloseSwapComponentUsd({ ...base, actualSwapCostUsd: 12.5 })).toEqual({
      swapCostUsd: 12.5,
      source: "actual",
    });
    // A measured zero-cost swap is an actual, not a missing value.
    expect(liveCloseSwapComponentUsd({ ...base, actualSwapCostUsd: 0 })).toEqual({
      swapCostUsd: 0,
      source: "actual",
    });
  });

  it("falls back to the modeled leg on absent/invalid actuals", () => {
    for (const actualSwapCostUsd of [null, undefined, Number.NaN, -1, Infinity]) {
      expect(liveCloseSwapComponentUsd({ ...base, actualSwapCostUsd })).toEqual({
        swapCostUsd: 5,
        source: "modeled",
      });
    }
    expect(
      liveCloseSwapComponentUsd({ ...base, positionSizeUsd: 0, actualSwapCostUsd: 5 }),
    ).toEqual({
      swapCostUsd: 0,
      source: "modeled",
    });
  });
});

describe("resolveModeledBaseFeeRate (dynamic precedence, modeled provenance)", () => {
  it("datapi baseFeePct wins over on-chain and binStep model", () => {
    expect(resolveModeledBaseFeeRate({ baseFeePct: 0.3, baseFeeRate: 0.002, binStep: 20 })).toEqual(
      { rate: 0.003, source: "datapi-base-fee-pct" },
    );
  });

  it("on-chain base fee wins over the binStep model when no datapi pct", () => {
    expect(resolveModeledBaseFeeRate({ baseFeeRate: 0.002, binStep: 20 })).toEqual({
      rate: 0.002,
      source: "onchain-base-fee",
    });
    // A zero/invalid datapi pct is missing evidence, not a 0% fee.
    expect(
      resolveModeledBaseFeeRate({ baseFeePct: 0, baseFeeRate: 0.002, binStep: 20 })?.source,
    ).toBe("onchain-base-fee");
    expect(
      resolveModeledBaseFeeRate({ baseFeePct: 150, baseFeeRate: 0.002, binStep: 20 })?.source,
    ).toBe("onchain-base-fee");
  });

  it("falls back to the generic binStep model, tagged as modeled", () => {
    expect(resolveModeledBaseFeeRate({ binStep: 100 })).toEqual({
      rate: 0.0025 + 100 / 10_000,
      source: "binstep-model",
    });
    expect(resolveModeledBaseFeeRate({ binStep: 20 })?.rate).toBeCloseTo(0.0045, 12);
  });

  it("null when no tier is usable — unknown, never a fabricated rate", () => {
    expect(resolveModeledBaseFeeRate({})).toBeNull();
    expect(
      resolveModeledBaseFeeRate({ baseFeePct: null, baseFeeRate: null, binStep: 0 }),
    ).toBeNull();
    expect(resolveModeledBaseFeeRate({ binStep: Number.NaN })).toBeNull();
    expect(resolveModeledBaseFeeRate({ binStep: -5 })).toBeNull();
  });
});
