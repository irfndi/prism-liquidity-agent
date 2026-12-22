/**
 * Range-width cohort diagnostic: pure bucketing + report integration.
 *
 * Failure modes guarded:
 * - unknown/malformed bin inputs never fabricate a range width;
 * - detailed width buckets are mutually exclusive with fixed labels and
 *   unknown-range trades stay in a separate coverage counter;
 * - bucket statistics never invent PnL for unpriced rows;
 * - report wiring reads ENTRY lower/upper bins and pool binStep, then exposes
 *   the block in JSON and the text report.
 */
import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import {
  rangeWidthPctFromBins,
  summarizeRangeCohorts,
  summarizeTicketSizeCohorts,
  type ClosedTradeCohortInput,
} from "../engine/report-range-cohorts.js";
import { formatReportText } from "../cli/report.js";
import { makeBinArray, makePosition } from "./helpers.js";
import type { PoolSnapshot } from "../engine/types.js";

describe("range width + buckets", () => {
  it("computes geometric width from binStep and exact bounds", () => {
    expect(rangeWidthPctFromBins({ binStep: 2, lowerBinId: -500, upperBinId: -432 })).toBeCloseTo(
      1.389,
      3,
    );
    expect(
      rangeWidthPctFromBins({ binStep: 100, lowerBinId: 44784, upperBinId: 44824 }),
    ).toBeCloseTo(50.38, 2);
    expect(rangeWidthPctFromBins({ binStep: null, lowerBinId: 0, upperBinId: 10 })).toBeNull();
    expect(rangeWidthPctFromBins({ binStep: 0, lowerBinId: 0, upperBinId: 10 })).toBeNull();
    expect(rangeWidthPctFromBins({ binStep: 10, lowerBinId: 10, upperBinId: 9 })).toBeNull();
    expect(rangeWidthPctFromBins({ binStep: 10, lowerBinId: 0.5, upperBinId: 10 })).toBeNull();
  });

  it("maps width buckets at exact boundaries", () => {
    const widths = [4.999, 5, 19.999, 20, 49.999, 50, null, -1];
    const rows: ClosedTradeCohortInput[] = widths.map((rangeWidthPct) => ({
      rangeWidthPct,
      depositedUsd: 10,
      realizedPnlUsd: 0,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      openedAtMs: 0,
      closedAtMs: 60_000,
      entryOverheadUsd: null,
    }));
    const block = summarizeRangeCohorts(rows);
    expect(block.buckets.map((bucket) => [bucket.label, bucket.closedTrades])).toEqual([
      ["<5%", 1],
      ["5-20%", 2],
      ["20-50%", 2],
      ["50%+", 1],
    ]);
    expect(block.unknownRangeTrades).toBe(2);
  });

  it("summarizes buckets with honest unknown and unpriced handling", () => {
    const rows: ClosedTradeCohortInput[] = [
      {
        rangeWidthPct: 1.39,
        depositedUsd: 100,
        realizedPnlUsd: 5,
        cumulativeFeesClaimedUsd: 1,
        cumulativeRewardsClaimedUsd: 0,
        openedAtMs: 0,
        closedAtMs: 60 * 60_000,
        entryOverheadUsd: null,
      },
      {
        rangeWidthPct: 4,
        depositedUsd: 100,
        realizedPnlUsd: -2,
        cumulativeFeesClaimedUsd: 0.5,
        cumulativeRewardsClaimedUsd: 0,
        openedAtMs: 0,
        closedAtMs: 120 * 60_000,
        entryOverheadUsd: null,
      },
      {
        rangeWidthPct: 10,
        depositedUsd: 100,
        realizedPnlUsd: 0,
        cumulativeFeesClaimedUsd: 0.1,
        cumulativeRewardsClaimedUsd: 0,
        openedAtMs: 0,
        closedAtMs: 60 * 60_000,
        entryOverheadUsd: null,
      },
      {
        rangeWidthPct: 30,
        depositedUsd: 50,
        realizedPnlUsd: null,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
        openedAtMs: 0,
        closedAtMs: 60 * 60_000,
        entryOverheadUsd: null,
      },
      {
        rangeWidthPct: 80,
        depositedUsd: 100,
        realizedPnlUsd: 10,
        cumulativeFeesClaimedUsd: 2,
        cumulativeRewardsClaimedUsd: 0,
        openedAtMs: 0,
        closedAtMs: 180 * 60_000,
        entryOverheadUsd: null,
      },
      {
        rangeWidthPct: null,
        depositedUsd: 100,
        realizedPnlUsd: 1,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
        openedAtMs: 0,
        closedAtMs: 60 * 60_000,
        entryOverheadUsd: null,
      },
    ];
    const block = summarizeRangeCohorts(rows);
    expect(block.closedTrades).toBe(6);
    expect(block.coveredTrades).toBe(5);
    expect(block.unknownRangeTrades).toBe(1);
    expect(block.buckets.map((bucket) => bucket.label)).toEqual(["<5%", "5-20%", "20-50%", "50%+"]);
    const [micro, narrow, wide, ultra] = block.buckets;
    expect(micro).toMatchObject({
      closedTrades: 2,
      pricedTrades: 2,
      wins: 1,
      losses: 1,
      winRatePct: 50,
      profitFactor: 2.5,
      claimedFeesUsd: 1.5,
      netRealizedPnlUsd: 3,
      netIlAdjustedPnlUsd: 1.5,
      medianHoldMinutes: 90,
    });
    expect(narrow).toMatchObject({
      closedTrades: 1,
      pricedTrades: 1,
      neutrals: 1,
      winRatePct: 0,
      profitFactor: null,
      netRealizedPnlUsd: 0,
    });
    expect(wide).toMatchObject({
      closedTrades: 1,
      pricedTrades: 0,
      unpricedTrades: 1,
      winRatePct: null,
      netRealizedPnlUsd: null,
      netIlAdjustedPnlUsd: null,
    });
    expect(ultra).toMatchObject({
      closedTrades: 1,
      pricedTrades: 1,
      wins: 1,
      winRatePct: 100,
      profitFactor: null,
      netRealizedPnlUsd: 10,
      claimedFeesUsd: 2,
      netIlAdjustedPnlUsd: 8,
      medianHoldMinutes: 180,
    });
  });
});

describe("entry-overhead cohort column", () => {
  const row = (overhead: number | null): ClosedTradeCohortInput => ({
    rangeWidthPct: 10,
    depositedUsd: 50,
    realizedPnlUsd: 1,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    openedAtMs: 0,
    closedAtMs: 60_000,
    entryOverheadUsd: overhead,
  });

  it("averages only measured overheads and never fabricates one", () => {
    const block = summarizeTicketSizeCohorts([row(1.2), row(null), row(1.5), row(0), row(-0.4)]);
    const large = block.buckets.find((bucket) => bucket.key === "large");
    // 1.2 and 1.5 are measured; null/0/negative are "not measured", not zero-cost.
    expect(large?.avgEntryOverheadUsd).toBeCloseTo(1.35, 6);
    expect(large?.closedTrades).toBe(5);
  });

  it("reports null when no close in the bucket measured overhead", () => {
    const block = summarizeTicketSizeCohorts([row(null), row(0)]);
    const large = block.buckets.find((bucket) => bucket.key === "large");
    expect(large?.avgEntryOverheadUsd).toBeNull();
  });

  it("reports null for an empty bucket", () => {
    const block = summarizeTicketSizeCohorts([]);
    for (const bucket of block.buckets) expect(bucket.avgEntryOverheadUsd).toBeNull();
  });
});

describe("ticket-size buckets", () => {
  it("maps deposit boundaries and counts unknown/non-positive deposits separately", () => {
    const deposits = [0.0001, 14.999, 15, 24.999, 25, 39.999, 40, 59.999, 60, 100, null, 0, -5];
    const rows: ClosedTradeCohortInput[] = deposits.map((depositedUsd) => ({
      rangeWidthPct: 50,
      depositedUsd,
      realizedPnlUsd: 1,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      openedAtMs: 0,
      closedAtMs: 60_000,
      entryOverheadUsd: null,
    }));
    const block = summarizeTicketSizeCohorts(rows);
    expect(block.buckets.map((bucket) => [bucket.label, bucket.closedTrades])).toEqual([
      ["<$15", 2],
      ["$15-25", 2],
      ["$25-40", 2],
      ["$40-60", 2],
      ["$60+", 2],
    ]);
    expect(block.closedTrades).toBe(13);
    expect(block.coveredTrades).toBe(10);
    expect(block.unknownDepositTrades).toBe(3);
  });
});

describe("report rangeCohorts wiring", () => {
  it("reads ENTRY bins + pool binStep into the report block and text output", async () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    const pool = "PoolRangeCohort11111111111111111111111111111";
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const openedAt = now - 2 * 3_600_000;
      const closedAt = now - 3_600_000;
      yield* db.savePosition(
        makePosition({
          poolAddress: pool,
          positionId: "range-closed",
          positionPubKey: "range-closed",
          depositedUsd: 100,
          currentValueUsd: 100,
          realizedPnlUsd: 10,
          cumulativeFeesClaimedUsd: 2,
          cumulativeRewardsClaimedUsd: 0,
          timestamp: openedAt,
          closedAt,
          entrySolPriceUsd: 100,
          realizedPnlSol: 0.1,
          entryOverheadUsd: 1.25,
        }),
      );
      yield* db.savePositionEvent({
        id: "range-entry-event",
        poolAddress: pool,
        positionPubKey: "range-closed",
        positionId: "range-closed",
        event: "ENTER",
        valueUsd: 100,
        feesUsd: null,
        price: null,
        metadata: { lowerBinId: 44784, upperBinId: 44824 },
        createdAt: openedAt,
      });
      const snap: PoolSnapshot = {
        poolAddress: pool,
        timestamp: closedAt,
        activeBinId: 44800,
        tvlUsd: 100_000,
        volume24hUsd: 50_000,
        fees24hUsd: 500,
        apr: 100,
        currentPrice: 1.5,
        binStep: 100,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        statsSource: "datapi",
        binArray: makeBinArray(),
      };
      yield* db.saveSnapshot(snap);
      return yield* buildReportAnalytics({ db, nowMs: now });
    });
    const report = await Effect.runPromise(Effect.provide(effect, layer));
    expect(report.rangeCohorts.closedTrades).toBeGreaterThanOrEqual(1);
    expect(report.rangeCohorts.coveredTrades).toBeGreaterThanOrEqual(1);
    const ultra = report.rangeCohorts.buckets.find((bucket) => bucket.key === "ultra-wide");
    expect(ultra?.closedTrades).toBeGreaterThanOrEqual(1);
    expect(ultra?.netRealizedPnlUsd).toBeGreaterThanOrEqual(10);
    const whale = report.ticketSizeCohorts.buckets.find((bucket) => bucket.key === "whale");
    expect(whale?.closedTrades).toBeGreaterThanOrEqual(1);
    expect(whale?.avgEntryOverheadUsd).toBeCloseTo(1.25, 6);
    const text = formatReportText(report);
    expect(text).toContain("entry overhead +$1.25");
    expect(text).toContain("Range-width cohorts");
    expect(text).toContain("Ticket-size cohorts");
  });
});
