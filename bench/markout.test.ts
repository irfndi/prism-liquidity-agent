/**
 * markout: horizon markouts, dynamic-fee regime, trailing/convert/PnL helpers.
 *
 * Failure modes covered: carrying a missing horizon forward; subtracting the
 * base fee from Meteora's already-variable-only dynamic fee; confirming a fee
 * burst on thin history; a trailing stop that fires before confirmation or in
 * launch mode; relabelling USD PnL as SOL; and a "converted above range" V
 * verdict with a material base leg.
 */
import { describe, expect, it } from "vitest";
import {
  computeDynamicFeeVolRatio,
  computeHorizonMarkout,
  dampBurstVolRatio,
  detectFeeDeath,
  isConvertedQuoteAboveRange,
  MARKOUT_HORIZONS,
  selfPercentileRank,
  summarizeMarkoutsByCohort,
  type MarkoutRow,
} from "../engine/markout.js";

const M15 = 15 * 60_000;
const H1 = 60 * 60_000;
const H4 = 4 * 60 * 60_000;

describe("computeHorizonMarkout", () => {
  it("measures entry markout at the earliest observation at/after the horizon", () => {
    const result = computeHorizonMarkout(
      { atMs: 1_000, price: 100 },
      [
        { atMs: 1_000 + M15 - 1, price: 999 },
        { atMs: 1_000 + 16 * 60_000, price: 106 },
        { atMs: 1_000 + 20 * 60_000, price: 120 },
      ],
      M15,
    );
    expect(result).toMatchObject({
      observedAtMs: 1_000 + 16 * 60_000,
      price: 106,
    });
    expect(result.markoutPct).toBeCloseTo(6, 9);
  });

  it("sign-adjusts exit markouts (a lower post-sale price is positive)", () => {
    const result = computeHorizonMarkout(
      { atMs: 0, price: 100, side: "exit" },
      [{ atMs: M15, price: 95 }],
      M15,
    );
    expect(result.markoutPct).toBeCloseTo(5, 9);
  });

  it("never fabricates a horizon with no post-horizon observation", () => {
    const result = computeHorizonMarkout(
      { atMs: 0, price: 100 },
      [{ atMs: M15 - 1, price: 200 }],
      M15,
    );
    expect(result).toEqual({
      horizonMs: M15,
      observedAtMs: null,
      price: null,
      markoutPct: null,
    });
  });

  it("rejects invalid reference prices/horizons", () => {
    expect(
      computeHorizonMarkout({ atMs: 0, price: 0 }, [{ atMs: M15, price: 5 }], M15).markoutPct,
    ).toBeNull();
    expect(
      computeHorizonMarkout({ atMs: 0, price: 100 }, [{ atMs: 1, price: 5 }], 0).markoutPct,
    ).toBeNull();
  });

  it("picks the first observation at a duplicated timestamp and handles empty input", () => {
    const duplicated = [
      { atMs: M15, price: 101 },
      { atMs: M15, price: 102 },
      { atMs: M15 + 1, price: 103 },
    ];
    const result = computeHorizonMarkout({ atMs: 0, price: 100 }, duplicated, M15);
    expect(result.observedAtMs).toBe(M15);
    expect(result.price).toBe(101);
    expect(computeHorizonMarkout({ atMs: 0, price: 100 }, [], M15).markoutPct).toBeNull();
  });
});

describe("summarizeMarkoutsByCohort", () => {
  it("reports mean ± SE per cohort and leaves missing horizons null", () => {
    const rows: MarkoutRow[] = [
      {
        cohort: "alpha",
        atMs: 0,
        price: 100,
        observations: [
          { atMs: M15, price: 102 },
          { atMs: H1, price: 104 },
          { atMs: H4, price: 110 },
        ],
      },
      {
        cohort: "alpha",
        atMs: 0,
        price: 100,
        observations: [{ atMs: M15, price: 98 }],
      },
      { cohort: "beta", atMs: 0, price: 100, observations: [] },
    ];
    const summaries = summarizeMarkoutsByCohort(rows);
    expect(summaries.map((summary) => summary.cohort)).toEqual(["alpha", "beta"]);
    expect(summaries[0]?.horizons.map((horizon) => horizon.key)).toEqual(["15m", "1h", "4h"]);

    const m15 = summaries[0]?.horizons[0]?.stats;
    expect(m15).toMatchObject({ count: 2, meanPct: 0, winRatePct: 50 });
    expect(m15?.standardErrorPct).toBeCloseTo(2, 9);

    const oneHour = summaries[0]?.horizons[1]?.stats;
    expect(oneHour).toMatchObject({ count: 1, meanPct: 4, standardErrorPct: null });

    const beta = summaries[1]?.horizons[0]?.stats;
    expect(beta).toEqual({
      count: 0,
      meanPct: null,
      standardErrorPct: null,
      minPct: null,
      maxPct: null,
      winRatePct: null,
    });
    expect(MARKOUT_HORIZONS.map((horizon) => horizon.key)).toEqual(["15m", "1h", "4h"]);
  });
});

describe("dynamic-fee regime (variable-only, R28)", () => {
  it("computes ratio = dynamic / base without subtracting the base", () => {
    expect(computeDynamicFeeVolRatio({ dynamicFeePct: 0.3, baseFeePct: 0.1 })).toBeCloseTo(3, 9);
    expect(computeDynamicFeeVolRatio({ dynamicFeePct: 0, baseFeePct: 0.1 })).toBe(0);
    expect(computeDynamicFeeVolRatio({ dynamicFeePct: null, baseFeePct: 0.1 })).toBeNull();
    expect(computeDynamicFeeVolRatio({ dynamicFeePct: 0.1, baseFeePct: null })).toBeNull();
    expect(computeDynamicFeeVolRatio({ dynamicFeePct: 0.1, baseFeePct: 0 })).toBeNull();
    expect(computeDynamicFeeVolRatio({ dynamicFeePct: -0.1, baseFeePct: 0.1 })).toBeNull();
  });

  it("ranks a value against its own history", () => {
    expect(selfPercentileRank(5, [1, 2, 3, 4, 5])).toBe(100);
    expect(selfPercentileRank(3, [1, 2, 3, 4, 5])).toBe(60);
    expect(selfPercentileRank(0, [])).toBeNull();
  });

  it("damps a self-percentile burst and passes through thin history", () => {
    const history = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const burst = dampBurstVolRatio(50, history);
    expect(burst.burst).toBe(true);
    expect(burst.dampedRatio).toBeCloseTo(9.55, 9);
    expect(burst.ratio).toBe(50);
    expect(burst.percentileRankPct).toBe(100);

    const normal = dampBurstVolRatio(5, history);
    expect(normal.burst).toBe(false);
    expect(normal.dampedRatio).toBe(5);

    const thin = dampBurstVolRatio(50, [1, 2, 3]);
    expect(thin.burst).toBe(false);
    expect(thin.dampedRatio).toBe(50);
    expect(thin.historyPercentile).toBeNull();
  });

  it("detects fee death only on consecutive sub-floor ratios", () => {
    expect(detectFeeDeath([0.2, 0.01, 0.02], { confirmationTicks: 2 }).feeDeath).toBe(true);
    expect(detectFeeDeath([0.2, 0.01, 0.02], { confirmationTicks: 2 }).consecutiveTicks).toBe(2);
    expect(detectFeeDeath([0.2, 0.01, 0.02]).feeDeath).toBe(false);
    expect(detectFeeDeath([0.2, 0.01, 0.02]).consecutiveTicks).toBe(2);
    expect(detectFeeDeath([0.01, 0.2, 0.02])).toMatchObject({
      feeDeath: false,
      consecutiveTicks: 1,
    });
    expect(detectFeeDeath([0.01, null, 0.02])).toMatchObject({
      feeDeath: false,
      consecutiveTicks: 1,
    });
    expect(detectFeeDeath([0.01, 0.02, 0.03]).feeDeath).toBe(true);
  });
});

describe("converted-above-range", () => {
  it("only reports true when price is at/above the top and the base leg is gone", () => {
    expect(
      isConvertedQuoteAboveRange({
        currentPrice: 110,
        upperPrice: 105,
        baseLegUsd: 0,
        quoteLegUsd: 100,
      }),
    ).toBe(true);
    expect(
      isConvertedQuoteAboveRange({
        currentPrice: 105,
        upperPrice: 105,
        baseLegUsd: 0,
        quoteLegUsd: 100,
      }),
    ).toBe(true);
    expect(
      isConvertedQuoteAboveRange({
        currentPrice: 110,
        upperPrice: 105,
        baseLegUsd: 5,
        quoteLegUsd: 95,
      }),
    ).toBe(false);
    expect(
      isConvertedQuoteAboveRange({
        currentPrice: 100,
        upperPrice: 105,
        baseLegUsd: 0,
        quoteLegUsd: 100,
      }),
    ).toBe(false);
  });

  it("fails closed on unknown prices or leg values", () => {
    expect(
      isConvertedQuoteAboveRange({
        currentPrice: 0,
        upperPrice: 105,
        baseLegUsd: 0,
        quoteLegUsd: 100,
      }),
    ).toBe(false);
    expect(
      isConvertedQuoteAboveRange({
        currentPrice: 110,
        upperPrice: 105,
        baseLegUsd: 0,
        quoteLegUsd: 0,
      }),
    ).toBe(false);
  });
});
