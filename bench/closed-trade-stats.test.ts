import { describe, expect, it } from "vitest";
import { closedWinRatePct, summarizeClosedTradeOutcomes } from "../engine/closed-trade-stats.js";
import { computeClosedTradeStats } from "../cli/lib/portfolio-evidence.js";

describe("closed-trade outcome arithmetic", () => {
  const mixed = [
    { realizedPnlUsd: 10 },
    { realizedPnlUsd: 4 },
    { realizedPnlUsd: -6 },
    { realizedPnlUsd: 0 },
    { realizedPnlUsd: 0 },
  ];

  it("keeps flat closes in the win-rate denominator as neutrals", () => {
    const summary = summarizeClosedTradeOutcomes(mixed);
    expect(summary.pricedTrades).toBe(5);
    expect(summary.wins).toBe(2);
    expect(summary.losses).toBe(1);
    expect(summary.neutrals).toBe(2);
    expect(summary.winRatePct).toBe(40);
    expect(summary.netRealizedPnlUsd).toBe(8);
  });

  it("skips unpriced closes instead of counting them as flat", () => {
    const summary = summarizeClosedTradeOutcomes([{ realizedPnlUsd: null }, { realizedPnlUsd: 2 }]);
    expect(summary.pricedTrades).toBe(1);
    expect(summary.unpricedTrades).toBe(1);
    expect(summary.neutrals).toBe(0);
    expect(summary.winRatePct).toBe(100);
    expect(closedWinRatePct(0, 0)).toBeNull();
  });

  it("matches the CLI portfolio stats on the same rows", () => {
    const stats = computeClosedTradeStats(
      mixed.map((row, index) => ({
        realizedPnlUsd: row.realizedPnlUsd,
        realizedPnlSol: null,
        closedAt: index,
        paperExitedAt: null,
      })),
    );
    expect(stats.winRatePct).toBe(40);
  });
});
