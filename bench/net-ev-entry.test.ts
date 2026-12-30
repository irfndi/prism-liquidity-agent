import { describe, expect, it } from "vitest";
import { scoreNetEvEntry, type NetEvScorerInput } from "../engine/net-ev-entry.js";

const BASE: NetEvScorerInput = {
  measuredStableDailyFeesUsd: 200,
  rangeShare: 0.05,
  holdHours: 4,
  priceVolBps: 300,
  binStepBps: 100,
  rangeWidthBins: 20,
  ticketSizeUsd: 50,
  roundTripCostBps: 200,
  minNetUsd: 0.05,
  minFeeToCostRatio: 1.5,
};

describe("scoreNetEvEntry", () => {
  it("scales fee capture by range share and hold hours", () => {
    const verdict = scoreNetEvEntry(BASE);
    expect(verdict.breakdown.expectedFeesUsd).toBeCloseTo(200 * 0.05 * (4 / 24), 10);
  });

  it("prices measured round-trip cost from basis points of the ticket", () => {
    const verdict = scoreNetEvEntry(BASE);
    expect(verdict.breakdown.roundTripCostUsd).toBeCloseTo(50 * 0.02, 10);
  });

  it("returns zero expected IL for a measured flat series", () => {
    const verdict = scoreNetEvEntry({ ...BASE, priceVolBps: 0 });
    expect(verdict.breakdown.expectedIlUsd).toBe(0);
  });

  it("prices IL off the geometric DLMM band ratio (bin step x bins)", () => {
    const narrow = scoreNetEvEntry({ ...BASE, binStepBps: 100, rangeWidthBins: 100 });
    expect(narrow.outcome).not.toBe("unknown-ev");
    expect(narrow.breakdown.expectedIlUsd).not.toBeNull();
    const wide = scoreNetEvEntry({ ...BASE, binStepBps: 100, rangeWidthBins: 20 });
    expect(narrow.breakdown.expectedIlUsd).toBeLessThan(wide.breakdown.expectedIlUsd ?? 0);
    // Wider bin step on the same bin count is a wider price band -> less IL.
    const wideStep = scoreNetEvEntry({ ...BASE, binStepBps: 200, rangeWidthBins: 20 });
    expect(wideStep.breakdown.expectedIlUsd).toBeLessThan(wide.breakdown.expectedIlUsd ?? 0);
  });

  it("allows a positive Net-EV entry and reports the full breakdown", () => {
    const verdict = scoreNetEvEntry(BASE);
    expect(verdict.outcome).toBe("allow");
    expect(verdict.breakdown.expectedIlUsd).not.toBeNull();
    expect(verdict.breakdown.netEvUsd).toBeCloseTo(
      (verdict.breakdown.expectedFeesUsd ?? 0) -
        (verdict.breakdown.expectedIlUsd ?? 0) -
        (verdict.breakdown.roundTripCostUsd ?? 0),
      10,
    );
  });

  it("preserves a measured zero round-trip cost (ratio leg passes, floor still governs)", () => {
    const zeroCost = scoreNetEvEntry({ ...BASE, roundTripCostBps: 0 });
    expect(zeroCost.outcome).toBe("allow");
    expect(zeroCost.breakdown.roundTripCostUsd).toBe(0);
    expect(zeroCost.breakdown.feeToCostRatio).toBe(Number.POSITIVE_INFINITY);
  });

  it("rejects when netEvUsd is below NET_EV_MIN_USD", () => {
    const verdict = scoreNetEvEntry({ ...BASE, measuredStableDailyFeesUsd: 6 });
    expect(verdict.outcome).toBe("reject");
    if (verdict.outcome === "reject") {
      expect(verdict.reason).toContain("[net-ev]");
      expect(verdict.reason).toContain("NET_EV_MIN_USD");
      expect(verdict.reason).toContain("expectedFeesUsd=");
      expect(verdict.reason).toContain("expectedIlUsd=");
      expect(verdict.reason).toContain("roundTripCostUsd=");
    }
  });

  it("rejects when the fee/cost ratio is below NET_EV_MIN_FEE_TO_COST_RATIO", () => {
    const verdict = scoreNetEvEntry({
      ...BASE,
      measuredStableDailyFeesUsd: 0.2,
      rangeShare: 1,
      priceVolBps: 0,
      roundTripCostBps: 50,
      minNetUsd: -100,
    });
    expect(verdict.outcome).toBe("reject");
    if (verdict.outcome === "reject") {
      expect(verdict.reason).toContain("NET_EV_MIN_FEE_TO_COST_RATIO");
    }
  });

  it("fails closed (unknown-ev) when fees are unmeasured", () => {
    const verdict = scoreNetEvEntry({ ...BASE, measuredStableDailyFeesUsd: null });
    expect(verdict.outcome).toBe("unknown-ev");
    if (verdict.outcome === "unknown-ev") {
      expect(verdict.reason).toContain("unknown-ev");
      expect(verdict.breakdown.expectedFeesUsd).toBeNull();
      expect(verdict.breakdown.netEvUsd).toBeNull();
    }
  });

  it("fails closed (unknown-ev) when costs are unmeasured or invalid", () => {
    const verdict = scoreNetEvEntry({ ...BASE, roundTripCostBps: null });
    expect(verdict.outcome).toBe("unknown-ev");
    if (verdict.outcome === "unknown-ev") {
      expect(verdict.reason).toContain("unknown-ev");
      expect(verdict.breakdown.roundTripCostUsd).toBeNull();
    }
    expect(scoreNetEvEntry({ ...BASE, roundTripCostBps: -1 }).outcome).toBe("unknown-ev");
  });

  it("fails closed (unknown-ev) when volatility or range geometry is unmeasured", () => {
    expect(scoreNetEvEntry({ ...BASE, priceVolBps: null }).outcome).toBe("unknown-ev");
    expect(scoreNetEvEntry({ ...BASE, binStepBps: null }).outcome).toBe("unknown-ev");
    expect(scoreNetEvEntry({ ...BASE, rangeWidthBins: null }).outcome).toBe("unknown-ev");
  });

  it("never fabricates $0.00 for an unknown field in the reject reason", () => {
    const verdict = scoreNetEvEntry({ ...BASE, priceVolBps: null });
    expect(verdict.outcome).toBe("unknown-ev");
    if (verdict.outcome === "unknown-ev") {
      expect(verdict.reason).toContain("expectedIlUsd=unknown");
      expect(verdict.reason).not.toContain("expectedIlUsd=$0.0000");
    }
  });
});
