import { describe, expect, it } from "vitest";
import {
  buildIdleBookReport,
  type DeploymentEnterRejection,
  type DeploymentPositionInterval,
} from "../engine/deployment-cadence.js";

const HOUR = 3_600_000;
const T0 = 1_800_000_000_000;

describe("deployment cadence analysis", () => {
  it("parses the first gate tag and classifies cadence vs safety cooldowns", () => {
    const rejections: DeploymentEnterRejection[] = [
      { timestampMs: T0, poolAddress: "p", reasoning: "no bracket here" },
      {
        timestampMs: T0 + 1,
        poolAddress: "p",
        reasoning:
          "[cooldown-gate] Re-entry cooldown after exit (churn throttle) — cooldown active",
      },
      {
        timestampMs: T0 + 2,
        poolAddress: "p",
        reasoning: "[cooldown-gate] Loss-cap exit — cooldown active for 12h",
      },
      {
        timestampMs: T0 + 3,
        poolAddress: "p",
        reasoning: "[cooldown-gate] [pool-pnl-kill-switch-consec] pool 2 consecutive priced losses",
      },
      { timestampMs: T0 + 4, poolAddress: "p", reasoning: "[churn-guard] cap reached" },
      { timestampMs: T0 + 5, poolAddress: "p", reasoning: "[entry-backoff] retry soon" },
      { timestampMs: T0 + 6, poolAddress: "p", reasoning: "[lane-cap] lane full" },
      { timestampMs: T0 + 7, poolAddress: "p", reasoning: "[wallet-reserve] low SOL" },
      {
        timestampMs: T0 + 8,
        poolAddress: "p",
        reasoning: "[fee-il-gate] Fee/IL 0.9 < 1.2",
      },
    ];
    const report = buildIdleBookReport({
      positions: [],
      rejections,
      windowStartMs: T0,
      windowEndMs: T0 + HOUR,
    });
    expect(report.rejectionsByGate).toMatchObject({
      unparsed: 1,
      "cooldown-gate": 3,
      "churn-guard": 1,
      "entry-backoff": 1,
      "lane-cap": 1,
      "wallet-reserve": 1,
      "fee-il-gate": 1,
    });
    expect(report.rejectionsByCategory).toMatchObject({
      quality: 2,
      cadence: 3,
      safety: 2,
      capacity: 1,
      sizing: 1,
    });
  });

  it("measures flat/1/2-slot occupancy across a window and ignores out-of-window rows", () => {
    const positions: DeploymentPositionInterval[] = [
      {
        positionId: "a",
        poolAddress: "p1",
        openedAtMs: T0 + 1 * HOUR,
        closedAtMs: T0 + 3 * HOUR,
        realizedPnlUsd: 1,
        symbol: "A",
      },
      {
        positionId: "b",
        poolAddress: "p2",
        openedAtMs: T0 + 2 * HOUR,
        closedAtMs: T0 + 5 * HOUR,
        realizedPnlUsd: 2,
        symbol: "B",
      },
      {
        positionId: "open",
        poolAddress: "p3",
        openedAtMs: T0 + 7 * HOUR,
        closedAtMs: null,
        realizedPnlUsd: null,
        symbol: "C",
      },
      {
        positionId: "before",
        poolAddress: "p0",
        openedAtMs: T0 - 5 * HOUR,
        closedAtMs: T0 - 1 * HOUR,
        realizedPnlUsd: 0,
        symbol: "OLD",
      },
    ];
    const report = buildIdleBookReport({
      positions,
      rejections: [],
      windowStartMs: T0,
      windowEndMs: T0 + 10 * HOUR,
    });
    // 0-1 flat, 1-2 one, 2-3 two, 3-5 one, 5-7 flat, 7-10 one.
    expect(report.flatHours).toBeCloseTo(3, 6);
    expect(report.occupancyPct.flat).toBeCloseTo(30, 6);
    expect(report.occupancyPct.one).toBeCloseTo(60, 6);
    expect(report.occupancyPct.twoPlus).toBeCloseTo(10, 6);
    expect(report.gapCount).toBe(2);
    expect(report.gaps.map((gap) => gap.durationHours).sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it("attributes each flat gap to its dominant gate and separates cadence-only pools", () => {
    const rejections: DeploymentEnterRejection[] = [
      // first gap [T0, T0+2h]: quality gate dominates
      {
        timestampMs: T0 + 0.5 * HOUR,
        poolAddress: "q1",
        reasoning: "[expected-profit] [risk-reward] expected net $0.14 < required $1.63",
      },
      {
        timestampMs: T0 + 0.6 * HOUR,
        poolAddress: "q2",
        reasoning: "[fee-il-gate] Fee/IL 0.9 < 1.2",
      },
      {
        timestampMs: T0 + 0.65 * HOUR,
        poolAddress: "q3",
        reasoning: "[expected-profit] expected net $-0.5 <= min $0",
      },
      {
        timestampMs: T0 + 0.7 * HOUR,
        poolAddress: "c1",
        reasoning: "[cooldown-gate] Re-entry cooldown after exit (churn throttle) — active",
      },
      // second gap [T0+4h, T0+7h]: only cadence-gated pages, one pool never
      // quality-rejected in the gap, one also quality-rejected.
      {
        timestampMs: T0 + 4.5 * HOUR,
        poolAddress: "good-pool",
        reasoning: "[cooldown-gate] Re-entry cooldown after exit (win-aware) — active",
      },
      {
        timestampMs: T0 + 5.5 * HOUR,
        poolAddress: "bad-pool",
        reasoning: "[cooldown-gate] Re-entry cooldown after exit (churn throttle) — active",
      },
      {
        timestampMs: T0 + 5.6 * HOUR,
        poolAddress: "bad-pool",
        reasoning: "[expected-profit] expected net $-0.1 <= min $0",
      },
      // safety cooldown is not cadence
      {
        timestampMs: T0 + 6 * HOUR,
        poolAddress: "loss-pool",
        reasoning: "[cooldown-gate] Loss-cap exit — cooldown active for 12h",
      },
      // out of window
      {
        timestampMs: T0 + 20 * HOUR,
        poolAddress: "ignored",
        reasoning: "[expected-profit] out of window",
      },
    ];
    const positions: DeploymentPositionInterval[] = [
      {
        positionId: "held",
        poolAddress: "held-pool",
        openedAtMs: T0 + 2 * HOUR,
        closedAtMs: T0 + 4 * HOUR,
        realizedPnlUsd: 0,
        symbol: "H",
      },
    ];
    const report = buildIdleBookReport({
      positions,
      rejections,
      windowStartMs: T0,
      windowEndMs: T0 + 10 * HOUR,
    });
    expect(report.rejectionsTotal).toBe(8);
    expect(report.flatRejectionsByGate).toMatchObject({
      "expected-profit": 3,
      "fee-il-gate": 1,
      "cooldown-gate": 4,
    });
    expect(report.flatRejectionsByCategory).toMatchObject({
      quality: 4,
      cadence: 3,
      safety: 1,
    });
    const byStart = new Map(report.gaps.map((gap) => [gap.startMs, gap]));
    const gapA = byStart.get(T0)!;
    const gapB = byStart.get(T0 + 4 * HOUR)!;
    expect(gapA.dominantGate).toBe("expected-profit");
    expect(gapA.dominantCategory).toBe("quality");
    expect(gapA.cadenceOnlyBlockedPools).toBe(1);
    expect(gapB.dominantGate).toBe("cooldown-gate");
    expect(gapB.dominantCategory).toBe("cadence");
    expect(gapB.cadenceBlockedPools).toBe(2);
    expect(gapB.cadenceOnlyBlockedPools).toBe(1);
    expect(report.cadenceDominatedGapCount).toBe(1);
    expect(report.cadenceDominatedGapHours).toBeCloseTo(6, 6);
  });
});
