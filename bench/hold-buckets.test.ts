import { describe, expect, it } from "vitest";
import {
  bucketForHoldMs,
  buildHoldBucketReport,
  type HoldBucketClose,
} from "../engine/hold-buckets.js";

const HOUR = 3_600_000;
const OPEN = 1_000_000_000_000;

function close(
  holdMs: number,
  realizedPnlUsd: number | null,
  overrides: Partial<HoldBucketClose> = {},
): HoldBucketClose {
  return {
    openedAtMs: OPEN,
    closedAtMs: OPEN + holdMs,
    realizedPnlUsd,
    positionMode: null,
    exitReason: null,
    ...overrides,
  };
}

describe("bucketForHoldMs boundaries", () => {
  it.each([
    [0, "<1h"],
    [HOUR - 1, "<1h"],
    [HOUR, "1-6h"],
    [6 * HOUR - 1, "1-6h"],
    [6 * HOUR, "6-48h"],
    [48 * HOUR - 1, "6-48h"],
    [48 * HOUR, ">48h"],
    [30 * 24 * HOUR, ">48h"],
  ] as const)("holdMs=%s → %s", (holdMs, bucket) => {
    expect(bucketForHoldMs(holdMs)).toBe(bucket);
  });

  it("unknown stays unknown (no fabricated bucket)", () => {
    expect(bucketForHoldMs(null)).toBe("unknown");
    expect(bucketForHoldMs(undefined)).toBe("unknown");
    expect(bucketForHoldMs(-1)).toBe("unknown");
    expect(bucketForHoldMs(NaN)).toBe("unknown");
    expect(bucketForHoldMs(Infinity)).toBe("unknown");
  });
});

describe("buildHoldBucketReport expectancy", () => {
  it("60% win-rate with negative expectancy: losses out-earn wins (forensics lesson)", () => {
    const closes: HoldBucketClose[] = [
      ...Array.from({ length: 6 }, () => close(2 * HOUR, 1)),
      ...Array.from({ length: 4 }, () => close(2 * HOUR, -5)),
    ];
    const report = buildHoldBucketReport(closes);
    expect(report.rows).toHaveLength(1);
    const row = report.rows[0]!;
    expect(row.bucket).toBe("1-6h");
    expect(row.lane).toBe("normal");
    expect(row.exitReason).toBe("unknown");
    expect(row.closes).toBe(10);
    expect(row.pricedCloses).toBe(10);
    expect(row.winRate).toBeCloseTo(0.6, 10);
    expect(row.netPnlUsd).toBeCloseTo(-14, 10);
    expect(row.expectancyUsd).toBeCloseTo(-1.4, 10);
    expect(row.avgWinUsd).toBeCloseTo(1, 10);
    expect(row.avgLossUsd).toBeCloseTo(-5, 10);
    expect(row.profitFactor).toBeCloseTo(0.3, 10);
  });

  it("NULL realized counts closes but never PnL; missing timestamps land in unknown", () => {
    const report = buildHoldBucketReport([
      close(30 * 60_000, null),
      {
        openedAtMs: OPEN,
        closedAtMs: null,
        realizedPnlUsd: 10,
        positionMode: "launch",
        exitReason: "launch-timebox",
      },
    ]);
    const short = report.rows.find((r) => r.bucket === "<1h")!;
    expect(short.closes).toBe(1);
    expect(short.pricedCloses).toBe(0);
    expect(short.netPnlUsd).toBe(0);
    expect(short.winRate).toBeNull();
    expect(short.expectancyUsd).toBeNull();
    expect(short.profitFactor).toBeNull();

    const unknown = report.rows.find((r) => r.bucket === "unknown")!;
    expect(unknown.lane).toBe("launch");
    expect(unknown.exitReason).toBe("launch-timebox");
    expect(unknown.netPnlUsd).toBe(10);
  });

  it("crosses bucket × lane × exit reason and sorts by bucket order", () => {
    const report = buildHoldBucketReport([
      close(72 * HOUR, 5, { positionMode: "launch", exitReason: "launch-timebox" }),
      close(30 * 60_000, -2, { positionMode: "launch", exitReason: "launch-drawdown" }),
      close(30 * 60_000, 3, { positionMode: null, exitReason: "trailing-stop" }),
      close(30 * 60_000, -1, { positionMode: "  ", exitReason: "trailing-stop" }),
    ]);
    expect(report.rows.map((r) => `${r.bucket}/${r.lane}/${r.exitReason}`)).toEqual([
      "<1h/launch/launch-drawdown",
      "<1h/normal/trailing-stop",
      ">48h/launch/launch-timebox",
    ]);
    const normalShort = report.rows[1]!;
    expect(normalShort.closes).toBe(2);
    expect(normalShort.netPnlUsd).toBeCloseTo(2, 10);
    expect(report.bucketTotals.map((t) => t.bucket)).toEqual(["<1h", ">48h"]);
    // <1h total: -2 (launch) + 3 - 1 (normal) = 0 across 3 priced closes.
    expect(report.bucketTotals[0]!.netPnlUsd).toBeCloseTo(0, 10);
    expect(report.bucketTotals[0]!.expectancyUsd).toBeCloseTo(0, 10);
  });

  it("all-wins bucket has null profit factor denominator sides handled", () => {
    const report = buildHoldBucketReport([close(HOUR, 4), close(HOUR, 6)]);
    const row = report.rows[0]!;
    expect(row.profitFactor).toBeNull();
    expect(row.avgLossUsd).toBeNull();
    expect(row.avgWinUsd).toBeCloseTo(5, 10);
    expect(row.winRate).toBe(1);
  });

  it("empty input yields empty rows and totals", () => {
    expect(buildHoldBucketReport([])).toEqual({ rows: [], bucketTotals: [] });
  });
});
