import { describe, expect, it } from "vitest";
import {
  findConsecutiveLossTrips,
  findPoolPnlKillSwitchTrips,
} from "../engine/pool-pnl-kill-switch.js";

const config = { minClosedPositions: 3, thresholdUsd: -15 };

describe("pool PnL kill switch", () => {
  it("trips only when the latest N known closes net below the threshold", () => {
    const trips = findPoolPnlKillSwitchTrips(
      [
        { positionId: "a3", poolAddress: "A", realizedPnlUsd: -8 },
        { positionId: "a2", poolAddress: "A", realizedPnlUsd: -5 },
        { positionId: "a1", poolAddress: "A", realizedPnlUsd: -3 },
        { positionId: "old", poolAddress: "A", realizedPnlUsd: -100 },
        { positionId: "b3", poolAddress: "B", realizedPnlUsd: 10 },
        { positionId: "b2", poolAddress: "B", realizedPnlUsd: -10 },
        { positionId: "b1", poolAddress: "B", realizedPnlUsd: -10 },
      ],
      config,
    );

    expect(trips).toEqual([
      {
        poolAddress: "A",
        positionIds: ["a3", "a2", "a1"],
        realizedPnlUsd: -16,
      },
    ]);
  });

  it("requires N known realized closes and ignores unknown values", () => {
    expect(
      findPoolPnlKillSwitchTrips(
        [
          { positionId: "a3", poolAddress: "A", realizedPnlUsd: -8 },
          { positionId: "a2", poolAddress: "A", realizedPnlUsd: null },
          { positionId: "a1", poolAddress: "A", realizedPnlUsd: -8 },
        ],
        config,
      ),
    ).toEqual([]);
  });

  it("uses only the trailing window, not older losses", () => {
    expect(
      findPoolPnlKillSwitchTrips(
        [
          { positionId: "a3", poolAddress: "A", realizedPnlUsd: 5 },
          { positionId: "a2", poolAddress: "A", realizedPnlUsd: 5 },
          { positionId: "a1", poolAddress: "A", realizedPnlUsd: 5 },
          { positionId: "old", poolAddress: "A", realizedPnlUsd: -100 },
        ],
        config,
      ),
    ).toEqual([]);
  });
});

describe("consecutive-loss breaker (AX-X)", () => {
  const consec = { maxConsecLosses: 3 };
  const loss = (positionId: string, poolAddress = "A", realizedPnlUsd: number | null = -2) => ({
    positionId,
    poolAddress,
    realizedPnlUsd,
  });

  it("trips after N consecutive priced losses, newest-first", () => {
    const trips = findConsecutiveLossTrips(
      [loss("a3"), loss("a2"), loss("a1"), loss("b1", "B", -50)],
      consec,
    );
    expect(trips).toEqual([
      { poolAddress: "A", positionIds: ["a3", "a2", "a1"], realizedPnlUsd: -6, streakLength: 3 },
    ]);
  });

  it("a priced win (or flat) resets the streak", () => {
    expect(
      findConsecutiveLossTrips([loss("a4"), loss("a3", "A", 1), loss("a2"), loss("a1")], consec),
    ).toEqual([]);
    expect(findConsecutiveLossTrips([loss("a3"), loss("a2", "A", 0), loss("a1")], consec)).toEqual(
      [],
    );
    // Streak longer than N still reports the full streak.
    const trips = findConsecutiveLossTrips(
      [loss("a4"), loss("a3"), loss("a2"), loss("a1")],
      consec,
    );
    expect(trips).toEqual([
      {
        poolAddress: "A",
        positionIds: ["a4", "a3", "a2", "a1"],
        realizedPnlUsd: -8,
        streakLength: 4,
      },
    ]);
  });

  it("NULL realized neither counts nor breaks the streak (valued-only invariant)", () => {
    const trips = findConsecutiveLossTrips(
      [loss("a4"), loss("a3", "A", null), loss("a2"), loss("a1")],
      consec,
    );
    expect(trips).toEqual([
      { poolAddress: "A", positionIds: ["a4", "a2", "a1"], realizedPnlUsd: -6, streakLength: 3 },
    ]);
    // Non-finite values are equally invisible.
    expect(
      findConsecutiveLossTrips([loss("a3"), loss("a2", "A", Number.NaN), loss("a1")], consec),
    ).toEqual([]);
  });

  it("is off at maxConsecLosses 0 (and below)", () => {
    const feed = [loss("a3"), loss("a2"), loss("a1")];
    expect(findConsecutiveLossTrips(feed, { maxConsecLosses: 0 })).toEqual([]);
    expect(findConsecutiveLossTrips(feed, { maxConsecLosses: -2 })).toEqual([]);
  });

  it("groups interleaved pools independently", () => {
    const trips = findConsecutiveLossTrips(
      [loss("a2"), loss("b2", "B"), loss("a1"), loss("b1", "B", 5), loss("a0")],
      { maxConsecLosses: 2 },
    );
    expect(trips).toEqual([
      { poolAddress: "A", positionIds: ["a2", "a1", "a0"], realizedPnlUsd: -6, streakLength: 3 },
    ]);
  });
});
