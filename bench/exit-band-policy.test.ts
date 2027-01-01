import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXIT_BAND_THRESHOLDS,
  buildExitBandSensitivity,
  simulateExitBandReplay,
  type ExitBandObservation,
  type ExitBandPosition,
  type ExitBandThresholds,
} from "../engine/exit-band-policy.js";

const MINUTE = 60_000;
const T0 = 1_800_000_000_000;

function obs(
  minutes: number,
  markValueUsd: number,
  feesClaimedUsd = 0,
  extra: Partial<ExitBandObservation> = {},
): ExitBandObservation {
  return { atMs: T0 + minutes * MINUTE, markValueUsd, feesClaimedUsd, ...extra };
}

function position(
  overrides: Partial<ExitBandPosition> & { observations: ExitBandObservation[] },
): ExitBandPosition {
  return {
    positionId: "p1",
    poolAddress: "pool",
    depositedUsd: 100,
    openedAtMs: T0,
    closedAtMs: T0 + 30 * MINUTE,
    realizedPnlUsd: -40,
    observedExitReason: "[position-loss-cap]",
    positionMode: "normal",
    ...overrides,
  };
}

function withOverrides(overrides: Partial<ExitBandThresholds>): ExitBandThresholds {
  return { ...DEFAULT_EXIT_BAND_THRESHOLDS, ...overrides };
}

const CAP_ONLY = { trailingStopPct: null, feeDecayExitPct: null, netBleedFloorPctPerDay: null };

describe("exit-band counterfactual replay", () => {
  it("fires the loss cap on the first breach under the live defaults", () => {
    const pos = position({
      observations: [obs(0, 100), obs(10, 70), obs(20, 60), obs(30, 60)],
    });
    const summary = simulateExitBandReplay({
      positions: [pos],
      thresholds: withOverrides(CAP_ONLY),
    });
    expect(summary.positions).toBe(1);
    expect(summary.exitCounts["position-loss-cap"]).toBe(1);
    // First breach is the 20-minute mark at -40 (the 10-minute mark is only -30).
    expect(summary.totalPnlUsd).toBeCloseTo(-40, 5);
  });

  it("requires spaced confirm polls when the gate is raised to 2", () => {
    const single = position({
      observations: [obs(0, 100), obs(10, 60), obs(10.5, 62), obs(11, 61)],
      closedAtMs: T0 + 11 * MINUTE,
    });
    const spaced = position({
      observations: [obs(0, 100), obs(10, 60), obs(10.5, 62), obs(11.5, 61)],
      closedAtMs: T0 + 11.5 * MINUTE,
    });
    const gated = withOverrides({ ...CAP_ONLY, lossCapConfirmPolls: 2 });
    // Breaches 30s apart never advance the streak (the live mark cache is 60s).
    expect(
      simulateExitBandReplay({ positions: [single], thresholds: gated }).exitCounts[
        "position-loss-cap"
      ],
    ).toBe(0);
    expect(
      simulateExitBandReplay({ positions: [spaced], thresholds: gated }).exitCounts[
        "position-loss-cap"
      ],
    ).toBe(1);
  });

  it("resets the breach streak on a healthy observation", () => {
    const pos = position({
      observations: [obs(0, 100), obs(10, 60), obs(11, 90), obs(12, 60)],
      closedAtMs: T0 + 12 * MINUTE,
    });
    const summary = simulateExitBandReplay({
      positions: [pos],
      thresholds: withOverrides({ ...CAP_ONLY, lossCapConfirmPolls: 2 }),
    });
    expect(summary.exitCounts["position-loss-cap"]).toBe(0);
    expect(summary.exitCounts["path-end"]).toBe(1);
  });

  it("lets a severe breach bypass confirmation", () => {
    const pos = position({
      observations: [obs(0, 100), obs(10, 45), obs(30, 45)],
    });
    const summary = simulateExitBandReplay({
      positions: [pos],
      thresholds: withOverrides({ ...CAP_ONLY, lossCapConfirmPolls: 3 }),
    });
    expect(summary.exitCounts["position-loss-cap"]).toBe(1);
    expect(summary.totalPnlUsd).toBeCloseTo(-55, 5);
  });

  it("disables the loss cap when the threshold is null", () => {
    const pos = position({
      observations: [obs(0, 100), obs(10, 60), obs(30, 60)],
    });
    const summary = simulateExitBandReplay({
      positions: [pos],
      thresholds: withOverrides({ ...CAP_ONLY, positionLossCapPct: null }),
    });
    expect(summary.exitCounts["position-loss-cap"]).toBe(0);
    expect(summary.exitCounts["path-end"]).toBe(1);
  });

  it("fires the trailing stop after the configured confirm cycles", () => {
    const oneBreach = [obs(0, 100), obs(10, 120), obs(20, 105)];
    const twoBreaches = [obs(0, 100), obs(10, 120), obs(20, 105), obs(30, 104)];
    const fast = withOverrides({
      ...CAP_ONLY,
      trailingStopPct: 0.1,
      trailingStopConfirmCycles: 1,
    });
    const slow = withOverrides({
      ...CAP_ONLY,
      trailingStopPct: 0.1,
      trailingStopConfirmCycles: 2,
    });
    expect(
      simulateExitBandReplay({
        positions: [position({ observations: oneBreach })],
        thresholds: fast,
      }).exitCounts["trailing-stop"],
    ).toBe(1);
    expect(
      simulateExitBandReplay({
        positions: [position({ observations: oneBreach })],
        thresholds: slow,
      }).exitCounts["trailing-stop"],
    ).toBe(0);
    expect(
      simulateExitBandReplay({
        positions: [position({ observations: twoBreaches })],
        thresholds: slow,
      }).exitCounts["trailing-stop"],
    ).toBe(1);
  });

  it("fires fee decay below the fraction of the observed 1h-fee peak, normal lane only", () => {
    const observations = [obs(0, 100, 0, { fee1hUsd: 5 }), obs(30, 100, 0, { fee1hUsd: 1 })];
    const thresholds = withOverrides({
      ...CAP_ONLY,
      feeDecayExitPct: 0.25,
      feeDecayExitMinAgeMs: 900_000,
    });
    const normal = simulateExitBandReplay({
      positions: [position({ observations })],
      thresholds,
    });
    const launch = simulateExitBandReplay({
      positions: [position({ observations, positionMode: "launch" })],
      thresholds,
    });
    expect(normal.exitCounts["fee-decay"]).toBe(1);
    expect(launch.exitCounts["fee-decay"]).toBe(0);
  });

  it("classifies a saved loser by which came first: profit or a further adverse move", () => {
    const base = withOverrides({ ...CAP_ONLY, lossCapConfirmPolls: 2 });
    const recovered = position({
      closedAtMs: T0 + 10 * MINUTE,
      realizedPnlUsd: -30,
      observations: [obs(0, 100), obs(5, 70), obs(10, 70), obs(20, 85), obs(30, 101)],
    });
    const adverse = position({
      closedAtMs: T0 + 10 * MINUTE,
      realizedPnlUsd: -30,
      observations: [obs(0, 100), obs(5, 70), obs(10, 70), obs(20, 60), obs(30, 101)],
    });
    const recoveredSummary = simulateExitBandReplay({ positions: [recovered], thresholds: base });
    const adverseSummary = simulateExitBandReplay({ positions: [adverse], thresholds: base });
    expect(recoveredSummary.savedLosers).toBe(1);
    expect(recoveredSummary.savedLoserWinners).toBe(1);
    expect(recoveredSummary.savedLoserAdverse).toBe(0);
    expect(adverseSummary.savedLosers).toBe(1);
    expect(adverseSummary.savedLoserAdverse).toBe(1);
    expect(adverseSummary.savedLoserWinners).toBe(0);
  });

  it("reports win rate, expectancy and the drawdown of the cumulative curve", () => {
    const winner = position({
      positionId: "w",
      closedAtMs: T0 + 20 * MINUTE,
      realizedPnlUsd: 10,
      observations: [obs(0, 100), obs(20, 110)],
    });
    const loser = position({
      positionId: "l",
      closedAtMs: T0 + 10 * MINUTE,
      realizedPnlUsd: -30,
      observations: [obs(0, 100), obs(10, 70)],
    });
    const summary = simulateExitBandReplay({
      positions: [winner, loser],
      thresholds: withOverrides({ ...CAP_ONLY, positionLossCapPct: null }),
    });
    expect(summary.positions).toBe(2);
    expect(summary.wins).toBe(1);
    expect(summary.winRate).toBeCloseTo(0.5, 6);
    expect(summary.totalPnlUsd).toBeCloseTo(-20, 5);
    expect(summary.expectancyUsd).toBeCloseTo(-10, 5);
    expect(summary.maxDrawdownUsd).toBeCloseTo(30, 5);
  });

  it("returns one sensitivity row per threshold value along an axis", () => {
    const pos = position({
      observations: [obs(0, 100), obs(10, 60)],
      closedAtMs: T0 + 10 * MINUTE,
    });
    const rows = buildExitBandSensitivity({
      positions: [pos],
      base: withOverrides(CAP_ONLY),
      axis: "lossCapConfirmPolls",
      values: [1, 2, 3],
    });
    expect(rows).toHaveLength(3);
    expect(rows[0]?.summary.exitCounts["position-loss-cap"]).toBe(1);
    expect(rows[1]?.summary.exitCounts["position-loss-cap"]).toBe(0);
    expect(rows.every((row) => row.axis === "lossCapConfirmPolls")).toBe(true);
  });

  it("falls back to the observed close when a position has no mark path", () => {
    const summary = simulateExitBandReplay({
      positions: [position({ observations: [] })],
      thresholds: DEFAULT_EXIT_BAND_THRESHOLDS,
    });
    expect(summary.positions).toBe(1);
    expect(summary.totalPnlUsd).toBeCloseTo(-40, 5);
    expect(summary.exitCounts["path-end"]).toBe(1);
  });
});
