import { describe, it, expect } from "vitest";
import {
  clmmPositionValue,
  computePortfolioEquity,
  computePositionAnalytics,
  paperClmmMarkDetailsUsd,
  paperClmmMarkUsd,
  type PaperClmmMarkInput,
} from "../engine/pnl.js";

describe("computePortfolioEquity (issue #149)", () => {
  const pos = (overrides: Partial<{ v: number; d: number; f: number; r: number }> = {}) => ({
    currentValueUsd: overrides.v ?? 100,
    depositedUsd: overrides.d ?? 80,
    cumulativeFeesClaimedUsd: overrides.f ?? 5,
    cumulativeRewardsClaimedUsd: overrides.r ?? 0,
  });

  it("adds the liquid wallet to position value for true equity", () => {
    const result = computePortfolioEquity({
      walletBalanceUsd: 54.18,
      positions: [pos()],
    });
    expect(result.positionsValueUsd).toBe(100);
    expect(result.walletBalanceUsd).toBe(54.18);
    expect(result.totalEquityUsd).toBeCloseTo(154.18, 2);
  });

  it("computes positions-only unrealized P&L; the wallet stays in equity", () => {
    // wallet 54.18 + positions 36.82 = 91.00 equity; deposits 41.89.
    const result = computePortfolioEquity({
      walletBalanceUsd: 54.18,
      positions: [
        {
          currentValueUsd: 36.82,
          depositedUsd: 41.89,
          cumulativeFeesClaimedUsd: 0,
          cumulativeRewardsClaimedUsd: 0,
        },
      ],
    });
    expect(result.totalEquityUsd).toBeCloseTo(91.0, 2);
    // The idle wallet balance is NOT unrealized gain (the "+127% on a $54
    // wallet" artifact): unrealized = 36.82 − 41.89 = −5.07.
    expect(result.unrealizedPnlUsd).toBeCloseTo(-5.07, 2);
    expect(result.unrealizedPnlPct).toBeCloseTo(-12.1, 1);
    expect(result.walletKnown).toBe(true);
  });

  it("includes claimed fees and rewards in unrealized P&L (wallet excluded)", () => {
    const result = computePortfolioEquity({
      walletBalanceUsd: 10,
      positions: [
        {
          currentValueUsd: 100,
          depositedUsd: 100,
          cumulativeFeesClaimedUsd: 4,
          cumulativeRewardsClaimedUsd: 2,
        },
      ],
    });
    // positions 100 + fees 4 + rewards 2 − deposits 100 = 6 (wallet 10 is
    // equity, not P&L).
    expect(result.unrealizedPnlUsd).toBeCloseTo(6, 6);
    expect(result.unrealizedPnlPct).toBeCloseTo(6, 6);
    expect(result.totalEquityUsd).toBeCloseTo(110, 6);
  });

  it("falls back to positions-only equity when the wallet is unknown (no fabrication)", () => {
    const result = computePortfolioEquity({
      walletBalanceUsd: null,
      positions: [pos()],
    });
    expect(result.walletKnown).toBe(false);
    expect(result.walletBalanceUsd).toBe(0);
    expect(result.totalEquityUsd).toBeCloseTo(100, 6);
    // 100 + 5 − 80 = 25, same as the positions-only figure.
    expect(result.unrealizedPnlUsd).toBeCloseTo(25, 6);
  });

  it("skips non-finite position values and deposits", () => {
    const result = computePortfolioEquity({
      walletBalanceUsd: 10,
      positions: [
        {
          currentValueUsd: Number.NaN,
          depositedUsd: 50,
          cumulativeFeesClaimedUsd: 0,
          cumulativeRewardsClaimedUsd: 0,
        },
        {
          currentValueUsd: 20,
          depositedUsd: Number.POSITIVE_INFINITY,
          cumulativeFeesClaimedUsd: 0,
          cumulativeRewardsClaimedUsd: 0,
        },
        {
          currentValueUsd: 30,
          depositedUsd: 10,
          cumulativeFeesClaimedUsd: 0,
          cumulativeRewardsClaimedUsd: 0,
        },
      ],
    });
    expect(result.positionsValueUsd).toBeCloseTo(50, 6); // 20 + 30 (Infinity is in deposited, not value)
    expect(result.totalDepositedUsd).toBeCloseTo(60, 6); // 50 (NaN-value pos) + 10; Infinity deposit skipped
    expect(result.totalEquityUsd).toBeCloseTo(60, 6); // 50 + 10 wallet
  });

  it("handles an empty portfolio with a known wallet", () => {
    const result = computePortfolioEquity({ walletBalanceUsd: 100, positions: [] });
    expect(result.totalEquityUsd).toBe(100);
    expect(result.positionsValueUsd).toBe(0);
    // No positions → no unrealized P&L; the wallet is equity, not gain.
    expect(result.unrealizedPnlUsd).toBe(0);
    expect(result.unrealizedPnlPct).toBe(0);
    expect(result.walletKnown).toBe(true);
  });
});

describe("computePositionAnalytics net-if-closed economics", () => {
  const now = 1_700_000_000_000;
  const base = {
    depositedUsd: 1_000,
    currentValueUsd: 1_050,
    cumulativeFeesClaimedUsd: 20,
    entryPriceUsd: 100,
    entryAmountXUsd: 500,
    entryAmountYUsd: 500,
    openedAtMs: now - 2 * 24 * 60 * 60 * 1000,
    outOfRangeSinceMs: null,
  };

  it("netIfClosedPnlUsd === unrealizedPnlUsd − estimatedCloseCostUsd", () => {
    const paper = computePositionAnalytics(
      {
        ...base,
        closeCosts: {
          paperTrading: true,
          swapCostPct: 0.005,
          harvestCostUsd: 0.01,
          conversionCostPct: 0.05,
          txCostUsd: 0.001,
        },
      },
      null,
      now,
    );
    expect(paper.estimatedCloseCostUsd).toBeGreaterThan(0);
    expect(paper.netIfClosedPnlUsd).toBeCloseTo(
      paper.unrealizedPnlUsd - paper.estimatedCloseCostUsd,
      10,
    );
    expect(paper.netIfClosedPnlUsd).toBeLessThan(paper.unrealizedPnlUsd);

    const live = computePositionAnalytics(
      {
        ...base,
        closeCosts: {
          paperTrading: false,
          swapCostPct: 0.005,
          harvestCostUsd: 0.01,
          conversionCostPct: 0.05,
          txCostUsd: 0.001,
        },
      },
      null,
      now,
    );
    expect(live.estimatedCloseCostUsd).toBeGreaterThan(0);
    expect(live.netIfClosedPnlUsd).toBeCloseTo(
      live.unrealizedPnlUsd - live.estimatedCloseCostUsd,
      10,
    );
    // Live charges one exit swap leg + no paper conversion haircut.
    expect(live.estimatedCloseCostUsd).toBeLessThan(paper.estimatedCloseCostUsd);
  });

  it("leaves estimatedCloseCostUsd at 0 when no cost model is supplied", () => {
    const analytics = computePositionAnalytics(base, null, now);
    expect(analytics.estimatedCloseCostUsd).toBe(0);
    expect(analytics.netIfClosedPnlUsd).toBe(analytics.unrealizedPnlUsd);
  });

  it("uses realized lifetime counters when present and legacy stint otherwise", () => {
    const withCounters = computePositionAnalytics(
      {
        ...base,
        outOfRangeSinceMs: now - 50_000,
        inRangeMs: 90_000,
        trackedRangeMs: 100_000,
      },
      null,
      now,
    );
    expect(withCounters.timeInRangePct).toBeCloseTo(90, 6);
    const legacy = computePositionAnalytics(
      {
        ...base,
        openedAtMs: now - 100_000,
        outOfRangeSinceMs: now - 50_000,
      },
      null,
      now,
    );
    expect(legacy.timeInRangePct).toBeCloseTo(50, 6);
  });
});

describe("paperClmmMarkUsd", () => {
  const base = {
    depositedUsd: 1000,
    entryPriceUsd: 150,
    anchorBinId: 5000,
    currentPrice: 150,
    lowerBinId: 4980,
    upperBinId: 5020,
    binStep: 10,
  } satisfies PaperClmmMarkInput;

  it("uses the actual asymmetric entry legs for the HODL benchmark", () => {
    const result = clmmPositionValue({
      ...base,
      anchorPrice: 150,
      sizeUsd: 1000,
      currentPrice: 180,
      entryAmountXUsd: 250,
      entryAmountYUsd: 750,
    });
    // 250 USD of X appreciates by 20%; the 750 USD Y leg is flat.
    expect(result.hodlValueUsd).toBeCloseTo(1050, 6);
  });

  it("preserves a single-sided entry instead of inventing the missing leg", () => {
    const result = clmmPositionValue({
      ...base,
      anchorPrice: 150,
      sizeUsd: 1000,
      currentPrice: 180,
      entryAmountXUsd: 0,
      entryAmountYUsd: 1000,
    });
    expect(result.hodlValueUsd).toBeCloseTo(1000, 6);
  });

  it("marks cost basis at the anchor price (no phantom IL)", () => {
    expect(paperClmmMarkUsd(base)).toBeCloseTo(1000, 6);
  });

  it("shows IL on a price move (mark below HODL)", () => {
    // HODL at +10% would be 1050; the concentrated LP mark must be lower.
    const mark = paperClmmMarkUsd({ ...base, currentPrice: 165 });
    expect(mark).not.toBeNull();
    expect(mark!).toBeLessThan(1050);
    expect(mark!).toBeGreaterThan(0);
  });

  it("goes flat when price exits above the range (HODL keeps appreciating)", () => {
    const edge = paperClmmMarkUsd({ ...base, currentPrice: 160 });
    const far = paperClmmMarkUsd({ ...base, currentPrice: 300 });
    expect(edge).not.toBeNull();
    expect(far).not.toBeNull();
    // Fully in one token above the range: doubling the price again adds nothing.
    expect(far!).toBeCloseTo(edge!, 6);
  });

  it("fails open (null) when the entry anchor is unknown", () => {
    expect(paperClmmMarkUsd({ ...base, entryPriceUsd: null })).toBeNull();
    expect(paperClmmMarkUsd({ ...base, anchorBinId: null })).toBeNull();
    expect(paperClmmMarkUsd({ ...base, binStep: 0 })).toBeNull();
  });

  it("fails open (null) when the anchor sits outside the range (single-sided shape)", () => {
    expect(paperClmmMarkUsd({ ...base, anchorBinId: 4900 })).toBeNull();
    expect(paperClmmMarkUsd({ ...base, anchorBinId: 5100 })).toBeNull();
  });

  it("prefers the valuation anchor over the entry anchor when stamped", () => {
    // Rebalanced at 165 with value 900: the mark prices the 900 forward
    // from 165, not the original 1000 from 150.
    const mark = paperClmmMarkUsd({
      ...base,
      currentPrice: 165,
      valuationAnchorPriceUsd: 165,
      valuationAnchorBinId: 5000,
      valuationAnchorValueUsd: 900,
    });
    expect(mark).toBeCloseTo(900, 6);
  });

  // ─── Quote-USD conversion (#325) ─────────────────────────────────────────
  // Anchor stamped at entry: price 150, value 1000, quote (SOL) at $100.
  const anchored = {
    ...base,
    valuationAnchorPriceUsd: 150,
    valuationAnchorBinId: 5000,
    valuationAnchorValueUsd: 1000,
    valuationAnchorQuotePriceUsd: 100,
  } satisfies PaperClmmMarkInput;

  it("reprices ×2 on a quote-only move (pool price in quote terms unchanged)", () => {
    expect(paperClmmMarkUsd({ ...anchored, currentQuotePriceUsd: 200 })).toBeCloseTo(2000, 6);
  });

  it("scales a price-moved mark by the same quote ratio", () => {
    const legacy = paperClmmMarkUsd({ ...base, currentPrice: 165 });
    const adjusted = paperClmmMarkUsd({ ...anchored, currentPrice: 165, currentQuotePriceUsd: 50 });
    expect(legacy).not.toBeNull();
    expect(adjusted).not.toBeNull();
    expect(adjusted!).toBeCloseTo(legacy! * 0.5, 6);
  });

  it("is bit-identical to legacy when the quote price is unchanged", () => {
    const legacy = paperClmmMarkUsd({ ...base, currentPrice: 165 });
    expect(paperClmmMarkUsd({ ...anchored, currentPrice: 165, currentQuotePriceUsd: 100 })).toBe(
      legacy,
    );
  });

  it("falls back to the legacy mark when either quote price is unknown/invalid", () => {
    const legacy = paperClmmMarkUsd({ ...base, currentPrice: 165 });
    for (const currentQuotePriceUsd of [null, undefined, 0, -100, Number.NaN, Infinity]) {
      expect(paperClmmMarkUsd({ ...anchored, currentPrice: 165, currentQuotePriceUsd })).toBe(
        legacy,
      );
    }
    for (const valuationAnchorQuotePriceUsd of [null, undefined, 0, -1, Number.NaN]) {
      expect(
        paperClmmMarkUsd({
          ...anchored,
          currentPrice: 165,
          valuationAnchorQuotePriceUsd,
          currentQuotePriceUsd: 200,
        }),
      ).toBe(legacy);
    }
  });

  it("ignores a quote anchor not paired with a stamped valuation anchor", () => {
    // Entry-anchor fallback (legacy rows): the anchor quote describes a later
    // rebalance print, not the entry print, so it must not reprice the mark.
    const legacy = paperClmmMarkUsd({ ...base, currentPrice: 165 });
    expect(
      paperClmmMarkUsd({
        ...base,
        currentPrice: 165,
        valuationAnchorQuotePriceUsd: 100,
        currentQuotePriceUsd: 200,
      }),
    ).toBe(legacy);
  });

  it("reprices from a rebalance anchor quote (anchor value was USD then)", () => {
    const mark = paperClmmMarkUsd({
      ...base,
      currentPrice: 165,
      valuationAnchorPriceUsd: 165,
      valuationAnchorBinId: 5000,
      valuationAnchorValueUsd: 900,
      valuationAnchorQuotePriceUsd: 50,
      currentQuotePriceUsd: 100,
    });
    expect(mark).toBeCloseTo(1800, 6);
  });

  it("preserves single-sided leg shares across a rebalanced valuation anchor", () => {
    // Single-sided Y (quote-only) entered 1000 @150, range 4980-5020.
    // REBALANCE re-centers to 4960-5000 at price 142 and re-stamps the anchor
    // value to the live mark 950 while entryAmountXUsd/YUsd stay the original
    // 0 / 1000 print. The mark must normalize the legs to 0 / 950, not fall
    // back to 50/50 when the leg sum no longer equals the anchor value.
    const singleSidedY = {
      depositedUsd: 1000,
      entryPriceUsd: 150,
      anchorBinId: 5000,
      currentPrice: 150,
      lowerBinId: 4980,
      upperBinId: 5020,
      binStep: 10,
      entryAmountXUsd: 0,
      entryAmountYUsd: 1000,
    } satisfies PaperClmmMarkInput;
    expect(paperClmmMarkUsd(singleSidedY)).toBeCloseTo(1000, 6);

    const rebalancedY = {
      ...singleSidedY,
      lowerBinId: 4960,
      upperBinId: 5000,
      valuationAnchorPriceUsd: 142,
      valuationAnchorBinId: 4980,
      valuationAnchorValueUsd: 950,
    } satisfies PaperClmmMarkInput;
    // At the rebalance print the anchor value is preserved exactly.
    expect(paperClmmMarkUsd({ ...rebalancedY, currentPrice: 142 })).toBeCloseTo(950, 6);

    // Price rallies above the range: a quote-only position stays worth 950
    // (HODL clamp); the old 50/50 fallback overvalues it via a phantom X leg.
    const rallied = paperClmmMarkUsd({ ...rebalancedY, currentPrice: 150 });
    const correctReference = clmmPositionValue({
      sizeUsd: 950,
      anchorPrice: 142,
      anchorBinId: 4980,
      currentPrice: 150,
      lowerBinId: 4960,
      upperBinId: 5000,
      binStep: 10,
      entryAmountXUsd: 0,
      entryAmountYUsd: 950,
    }).lpValueUsd;
    const legacyFiftyFifty = paperClmmMarkUsd({
      ...rebalancedY,
      currentPrice: 150,
      entryAmountXUsd: 475,
      entryAmountYUsd: 475,
    });
    expect(rallied).not.toBeNull();
    expect(rallied!).toBeCloseTo(correctReference, 6);
    expect(rallied!).toBeCloseTo(950, 6);
    expect(legacyFiftyFifty).not.toBeNull();
    expect(legacyFiftyFifty!).toBeGreaterThan(rallied! + 1);

    // Single-sided X (base-only): a selloff clamps to the X-only HODL value,
    // not the 50/50 fallback's bloated HODL.
    const singleSidedX = {
      ...singleSidedY,
      entryAmountXUsd: 1000,
      entryAmountYUsd: 0,
    } satisfies PaperClmmMarkInput;
    const rebalancedX = {
      ...singleSidedX,
      lowerBinId: 4960,
      upperBinId: 5000,
      valuationAnchorPriceUsd: 142,
      valuationAnchorBinId: 4980,
      valuationAnchorValueUsd: 950,
    } satisfies PaperClmmMarkInput;
    const soldOff = paperClmmMarkUsd({ ...rebalancedX, currentPrice: 100 });
    const soldOffReference = clmmPositionValue({
      sizeUsd: 950,
      anchorPrice: 142,
      anchorBinId: 4980,
      currentPrice: 100,
      lowerBinId: 4960,
      upperBinId: 5000,
      binStep: 10,
      entryAmountXUsd: 950,
      entryAmountYUsd: 0,
    }).lpValueUsd;
    const soldOffFiftyFifty = paperClmmMarkUsd({
      ...rebalancedX,
      currentPrice: 100,
      entryAmountXUsd: 475,
      entryAmountYUsd: 475,
    });
    expect(soldOff).not.toBeNull();
    expect(soldOff!).toBeCloseTo(soldOffReference, 6);
    expect(soldOffFiftyFifty).not.toBeNull();
    expect(soldOffFiftyFifty!).toBeGreaterThan(soldOff! + 1);
  });

  it("stays continuous across a re-centered range (no fabrication jump)", () => {
    // Entry 1000 @150 (range 4980-5020); price 150 → 142, mark ~947;
    // rebalance re-centers to 4960-5000 and re-stamps the anchor at the
    // live print: the mark equals the anchor value exactly — no $332 jump.
    const before = paperClmmMarkUsd({ ...base, currentPrice: 142 });
    expect(before).not.toBeNull();
    const after = paperClmmMarkUsd({
      ...base,
      currentPrice: 142,
      lowerBinId: 4960,
      upperBinId: 5000,
      valuationAnchorPriceUsd: 142,
      valuationAnchorBinId: 4980,
      valuationAnchorValueUsd: before!,
    });
    expect(after).toBeCloseTo(before!, 6);
  });
});

describe("paperClmmMarkUsd single-sided outside anchor (paper SOL deep-bid research)", () => {
  // Deep flat SOL bid: anchor at active bin 5000 above the band [4875, 4999]
  // (binStep 100 = 1%/bin) funded 100% quote Y ($1,000).
  const deepBid = {
    depositedUsd: 1000,
    entryPriceUsd: 1,
    anchorBinId: 5000,
    currentPrice: 1,
    lowerBinId: 4875,
    upperBinId: 4999,
    binStep: 100,
    entryAmountXUsd: 0,
    entryAmountYUsd: 1000,
    valuationAnchorPriceUsd: 1,
    valuationAnchorBinId: 5000,
    valuationAnchorValueUsd: 1000,
    allowSingleSidedOutsideAnchor: true,
  } satisfies PaperClmmMarkInput;

  it("fails open (null) for an outside anchor unless the research flag is on", () => {
    const { allowSingleSidedOutsideAnchor: _allow, ...withoutFlag } = deepBid;
    expect(paperClmmMarkUsd(withoutFlag)).toBeNull();
    expect(paperClmmMarkUsd(deepBid)).toBeCloseTo(1000, 6);
  });

  it("marks unfilled quote flat at the anchor and converts Y->X on a dip", () => {
    const atEntry = paperClmmMarkDetailsUsd(deepBid);
    expect(atEntry).not.toBeNull();
    expect(atEntry!.totalUsd).toBeCloseTo(1000, 6);
    expect(atEntry!.xLegUsd).toBeCloseTo(0, 6);
    expect(atEntry!.yLegUsd).toBeCloseTo(1000, 6);

    const shallow = paperClmmMarkDetailsUsd({ ...deepBid, currentPrice: 0.92 });
    expect(shallow).not.toBeNull();
    expect(shallow!.totalUsd).toBeLessThan(1000);
    expect(shallow!.totalUsd).toBeGreaterThan(990);
    expect(shallow!.xLegUsd).toBeGreaterThan(0);
    expect(shallow!.yLegUsd).toBeGreaterThan(0);
    expect(shallow!.xLegUsd + shallow!.yLegUsd).toBeCloseTo(shallow!.totalUsd, 6);

    const deep = paperClmmMarkDetailsUsd({ ...deepBid, currentPrice: 0.2 });
    expect(deep).not.toBeNull();
    expect(deep!.totalUsd).toBeLessThan(shallow!.totalUsd);
    expect(deep!.xLegUsd).toBeCloseTo(deep!.totalUsd, 6);
    expect(deep!.yLegUsd).toBeCloseTo(0, 6);
    expect(paperClmmMarkUsd({ ...deepBid, currentPrice: 0.2 })).toBeCloseTo(deep!.totalUsd, 6);
  });

  it("reprices the deep-bid mark and legs by the quote USD ratio", () => {
    const base = paperClmmMarkDetailsUsd({
      ...deepBid,
      currentPrice: 0.92,
      valuationAnchorQuotePriceUsd: 100,
      currentQuotePriceUsd: 200,
    });
    const unaudited = paperClmmMarkDetailsUsd({ ...deepBid, currentPrice: 0.92 });
    expect(base).not.toBeNull();
    expect(unaudited).not.toBeNull();
    expect(base!.totalUsd).toBeCloseTo(unaudited!.totalUsd * 2, 6);
    expect(base!.xLegUsd).toBeCloseTo(unaudited!.xLegUsd * 2, 6);
    expect(base!.yLegUsd).toBeCloseTo(unaudited!.yLegUsd * 2, 6);
  });

  it("fails closed on non-single-sided legs for an outside anchor", () => {
    expect(
      paperClmmMarkUsd({
        ...deepBid,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
      }),
    ).toBeNull();
    expect(
      paperClmmMarkUsd({
        ...deepBid,
        entryAmountXUsd: undefined,
        entryAmountYUsd: undefined,
      }),
    ).toBeNull();
  });

  it("scales both leg values by the HODL clamp so they sum to the total mark", () => {
    // Reviewer-vector: HODL clamp reduces the scalar mark; unclamped legs used
    // to exceed the reported total.
    const details = paperClmmMarkDetailsUsd({
      depositedUsd: 1000,
      entryPriceUsd: 1,
      anchorBinId: 0,
      currentPrice: 1.005,
      lowerBinId: -1,
      upperBinId: 2,
      binStep: 100,
      valuationAnchorPriceUsd: 1,
      valuationAnchorBinId: 0,
      valuationAnchorValueUsd: 1000,
    });
    expect(details).not.toBeNull();
    expect(details!.totalUsd).toBeCloseTo(1002.5, 6);
    expect(details!.xLegUsd + details!.yLegUsd).toBeCloseTo(details!.totalUsd, 6);
    expect(details!.xLegUsd + details!.yLegUsd).toBeLessThan(details!.totalUsd + 1e-9);
  });

  it("prices a single-sided X offer above market when anchored below its range", () => {
    const above = {
      depositedUsd: 1000,
      entryPriceUsd: 1,
      anchorBinId: 5000,
      currentPrice: 1,
      lowerBinId: 5001,
      upperBinId: 5125,
      binStep: 100,
      entryAmountXUsd: 1000,
      entryAmountYUsd: 0,
      valuationAnchorPriceUsd: 1,
      valuationAnchorBinId: 5000,
      valuationAnchorValueUsd: 1000,
      allowSingleSidedOutsideAnchor: true,
    } satisfies PaperClmmMarkInput;
    const atEntry = paperClmmMarkDetailsUsd(above);
    expect(atEntry).not.toBeNull();
    expect(atEntry!.totalUsd).toBeCloseTo(1000, 6);
    expect(atEntry!.xLegUsd).toBeCloseTo(1000, 6);
    expect(atEntry!.yLegUsd).toBeCloseTo(0, 6);
    expect(paperClmmMarkUsd({ ...above, allowSingleSidedOutsideAnchor: false })).toBeNull();
  });
});
