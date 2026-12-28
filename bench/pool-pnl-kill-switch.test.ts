import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { armConsecutiveLossCooldowns } from "../engine/cycle/program-policy.js";
import { poolCooldownWriteFailures } from "../engine/cycle/cycle-support.js";
import {
  findConsecutiveLossTrips,
  findPoolPnlKillSwitchTrips,
} from "../engine/pool-pnl-kill-switch.js";
import type { PoolCooldown } from "../engine/types.js";
import { makeDb } from "./helpers.js";

const config = { minClosedPositions: 3, thresholdUsd: -15 };

describe("pool PnL kill switch", () => {
  it("trips only when the latest N known closes net below the threshold", async () => {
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

  it("requires N known realized closes and ignores unknown values", async () => {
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

  it("uses only the trailing window, not older losses", async () => {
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

  it("trips after N consecutive priced losses, newest-first", async () => {
    const trips = await findConsecutiveLossTrips(
      [loss("a3"), loss("a2"), loss("a1"), loss("b1", "B", -50)],
      consec,
    );
    expect(trips).toEqual([
      {
        poolAddress: "A",
        positionIds: ["a3", "a2", "a1"],
        realizedPnlUsd: -6,
        streakLength: 3,
        latestLossClosedAt: null,
      },
    ]);
  });

  it("a priced win (or flat) resets the streak", async () => {
    expect(
      await findConsecutiveLossTrips(
        [loss("a4"), loss("a3", "A", 1), loss("a2"), loss("a1")],
        consec,
      ),
    ).toEqual([]);
    expect(
      await findConsecutiveLossTrips([loss("a3"), loss("a2", "A", 0), loss("a1")], consec),
    ).toEqual([]);
    // Streak longer than N still reports the full streak.
    const trips = await findConsecutiveLossTrips(
      [loss("a4"), loss("a3"), loss("a2"), loss("a1")],
      consec,
    );
    expect(trips).toEqual([
      {
        poolAddress: "A",
        positionIds: ["a4", "a3", "a2", "a1"],
        realizedPnlUsd: -8,
        streakLength: 4,
        latestLossClosedAt: null,
      },
    ]);
  });

  it("NULL realized neither counts nor breaks the streak (valued-only invariant)", async () => {
    const trips = await findConsecutiveLossTrips(
      [loss("a4"), loss("a3", "A", null), loss("a2"), loss("a1")],
      consec,
    );
    expect(trips).toEqual([
      {
        poolAddress: "A",
        positionIds: ["a4", "a2", "a1"],
        realizedPnlUsd: -6,
        streakLength: 3,
        latestLossClosedAt: null,
      },
    ]);
    // Non-finite values are equally invisible.
    expect(
      await findConsecutiveLossTrips([loss("a3"), loss("a2", "A", Number.NaN), loss("a1")], consec),
    ).toEqual([]);
  });

  it("is off at maxConsecLosses 0 (and below)", async () => {
    const feed = [loss("a3"), loss("a2"), loss("a1")];
    expect(await findConsecutiveLossTrips(feed, { maxConsecLosses: 0 })).toEqual([]);
    expect(await findConsecutiveLossTrips(feed, { maxConsecLosses: -2 })).toEqual([]);
  });

  it("groups interleaved pools independently", async () => {
    const trips = await findConsecutiveLossTrips(
      [loss("a2"), loss("b2", "B"), loss("a1"), loss("b1", "B", 5), loss("a0")],
      { maxConsecLosses: 2 },
    );
    expect(trips).toEqual([
      {
        poolAddress: "A",
        positionIds: ["a2", "a1", "a0"],
        realizedPnlUsd: -6,
        streakLength: 3,
        latestLossClosedAt: null,
      },
    ]);
  });

  it("ignores immaterial scratch losses (neither counts nor breaks the streak)", async () => {
    const scratch = (positionId: string, realizedPnlUsd: number, depositedUsd: number) => ({
      positionId,
      poolAddress: "A",
      realizedPnlUsd,
      depositedUsd,
    });
    // $0.04 on $40 is below BOTH the $0.50 absolute floor and the 1% floor.
    expect(
      await findConsecutiveLossTrips(
        [scratch("s3", -0.04, 40), scratch("s2", -0.03, 40), scratch("s1", -0.08, 40)],
        { maxConsecLosses: 2 },
      ),
    ).toEqual([]);
    // Skipped scratch closes do not break a real streak either.
    const trips = await findConsecutiveLossTrips(
      [loss("a3"), scratch("s2", -0.04, 40), loss("a1")],
      {
        maxConsecLosses: 2,
      },
    );
    expect(trips).toEqual([
      {
        poolAddress: "A",
        positionIds: ["a3", "a1"],
        realizedPnlUsd: -4,
        streakLength: 2,
        latestLossClosedAt: null,
      },
    ]);
  });

  it("materiality is OR across absolute USD and percentage-of-deposit floors", async () => {
    // $0.25 on $20 = 1.25% >= 1%: material by percentage even below $0.50.
    const pctMaterial = await findConsecutiveLossTrips(
      [
        { positionId: "p2", poolAddress: "A", realizedPnlUsd: -0.25, depositedUsd: 20 },
        { positionId: "p1", poolAddress: "A", realizedPnlUsd: -0.25, depositedUsd: 20 },
      ],
      { maxConsecLosses: 2 },
    );
    expect(pctMaterial).toEqual([
      {
        poolAddress: "A",
        positionIds: ["p2", "p1"],
        realizedPnlUsd: -0.5,
        streakLength: 2,
        latestLossClosedAt: null,
      },
    ]);
    // $0.60 on $1,000 = 0.06% < 1% but >= $0.50: material by absolute USD.
    const absMaterial = await findConsecutiveLossTrips(
      [
        { positionId: "d2", poolAddress: "A", realizedPnlUsd: -0.6, depositedUsd: 1000 },
        { positionId: "d1", poolAddress: "A", realizedPnlUsd: -0.6, depositedUsd: 1000 },
      ],
      { maxConsecLosses: 2 },
    );
    expect(absMaterial).toHaveLength(1);
    // Boundary is inclusive on both legs.
    expect(
      await findConsecutiveLossTrips(
        [
          { positionId: "b2", poolAddress: "A", realizedPnlUsd: -0.5, depositedUsd: 1000 },
          { positionId: "b1", poolAddress: "A", realizedPnlUsd: -0.5, depositedUsd: 1000 },
        ],
        { maxConsecLosses: 2 },
      ),
    ).toHaveLength(1);
    expect(
      await findConsecutiveLossTrips(
        [
          { positionId: "c2", poolAddress: "A", realizedPnlUsd: -0.1, depositedUsd: 10 },
          { positionId: "c1", poolAddress: "A", realizedPnlUsd: -0.1, depositedUsd: 10 },
        ],
        { maxConsecLosses: 2 },
      ),
    ).toHaveLength(1);
  });

  it("both floors 0 restores count-every-negative-close mode", async () => {
    const trips = await findConsecutiveLossTrips(
      [
        { positionId: "z2", poolAddress: "A", realizedPnlUsd: -0.01 },
        { positionId: "z1", poolAddress: "A", realizedPnlUsd: -0.01 },
      ],
      { maxConsecLosses: 2, minLossUsd: 0, minLossPct: 0 },
    );
    expect(trips).toEqual([
      {
        poolAddress: "A",
        positionIds: ["z2", "z1"],
        realizedPnlUsd: -0.02,
        streakLength: 2,
        latestLossClosedAt: null,
      },
    ]);
  });

  it("percentage-only mode ignores losses without a known positive deposit", async () => {
    expect(
      await findConsecutiveLossTrips(
        [
          { positionId: "n2", poolAddress: "A", realizedPnlUsd: -0.5 },
          { positionId: "n1", poolAddress: "A", realizedPnlUsd: -0.5 },
        ],
        { maxConsecLosses: 2, minLossUsd: 0, minLossPct: 0.01 },
      ),
    ).toEqual([]);
    expect(
      await findConsecutiveLossTrips(
        [
          { positionId: "d2", poolAddress: "A", realizedPnlUsd: -0.5, depositedUsd: 0 },
          { positionId: "d1", poolAddress: "A", realizedPnlUsd: -0.5, depositedUsd: -10 },
        ],
        { maxConsecLosses: 2, minLossUsd: 0, minLossPct: 0.01 },
      ),
    ).toEqual([]);
  });

  it("reports the newest material losing close timestamp", async () => {
    const trips = await findConsecutiveLossTrips(
      [
        { positionId: "t2", poolAddress: "A", realizedPnlUsd: -2, closedAt: 2_000 },
        { positionId: "t1", poolAddress: "A", realizedPnlUsd: -2, closedAt: 1_000 },
      ],
      { maxConsecLosses: 2 },
    );
    expect(trips[0]?.latestLossClosedAt).toBe(2_000);
    // Missing/zero/NaN timestamps report null (legacy callers fall back to now).
    for (const closedAt of [undefined, null, 0, -5, Number.NaN]) {
      const legacy = await findConsecutiveLossTrips(
        [
          { positionId: "l2", poolAddress: "A", realizedPnlUsd: -2, closedAt },
          { positionId: "l1", poolAddress: "A", realizedPnlUsd: -2, closedAt },
        ],
        { maxConsecLosses: 2 },
      );
      expect(legacy[0]?.latestLossClosedAt).toBeNull();
    }
  });
});

describe("consecutive-loss cooldown arm stale-close guard", () => {
  const POOL = "ConsecStaleGuardPool111111111111111111111111";
  const COOLDOWN_MS = 48 * 60 * 60 * 1000;
  const loss = (positionId: string, closedAt?: number) => ({
    positionId,
    poolAddress: POOL,
    realizedPnlUsd: -2,
    depositedUsd: 100,
    closedAt,
  });

  function fakeDb() {
    const setCalls: PoolCooldown[] = [];
    const db = makeDb({
      getPoolCooldown: () => Effect.succeed(null),
      setPoolCooldown: (cooldown) =>
        Effect.sync(() => {
          setCalls.push(cooldown);
        }),
    });
    return { db, setCalls };
  }

  it("caps the armed horizon at newest material close + cooldown (never now + cooldown)", async () => {
    const now = Date.now();
    const closedAt = now - 3_600_000;
    const { db, setCalls } = fakeDb();
    await Effect.runPromise(
      armConsecutiveLossCooldowns({
        db,
        closedPositions: [loss("a2", closedAt), loss("a1", closedAt - 3_600_000)],
        maxConsecLosses: 2,
        cooldownMs: COOLDOWN_MS,
        minLossUsd: 0.5,
        minLossPct: 0.01,
      }),
    );
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]?.cooldownUntil).toBe(closedAt + COOLDOWN_MS);
    expect(setCalls[0]?.cooldownUntil).toBeLessThan(now + COOLDOWN_MS);
  });

  it("skips a stale streak whose newest material close is older than the cooldown", async () => {
    const now = Date.now();
    const closedAt = now - COOLDOWN_MS - 1;
    const { db, setCalls } = fakeDb();
    poolCooldownWriteFailures.add(POOL);
    await Effect.runPromise(
      armConsecutiveLossCooldowns({
        db,
        closedPositions: [loss("a2", closedAt), loss("a1", closedAt - 1_000)],
        maxConsecLosses: 2,
        cooldownMs: COOLDOWN_MS,
      }),
    );
    expect(setCalls).toEqual([]);
    expect(poolCooldownWriteFailures.has(POOL)).toBe(false);
  });

  it("falls back to now when closedAt is missing in legacy callers", async () => {
    const before = Date.now();
    const { db, setCalls } = fakeDb();
    await Effect.runPromise(
      armConsecutiveLossCooldowns({
        db,
        closedPositions: [loss("a2"), loss("a1")],
        maxConsecLosses: 2,
        cooldownMs: COOLDOWN_MS,
      }),
    );
    const after = Date.now();
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]?.cooldownUntil).toBeGreaterThanOrEqual(before + COOLDOWN_MS);
    expect(setCalls[0]?.cooldownUntil).toBeLessThanOrEqual(after + COOLDOWN_MS);
  });

  it("ignores immaterial scratch closes when arming", async () => {
    const now = Date.now();
    const { db, setCalls } = fakeDb();
    await Effect.runPromise(
      armConsecutiveLossCooldowns({
        db,
        closedPositions: [
          {
            positionId: "s2",
            poolAddress: POOL,
            realizedPnlUsd: -0.04,
            depositedUsd: 40,
            closedAt: now - 1000,
          },
          {
            positionId: "s1",
            poolAddress: POOL,
            realizedPnlUsd: -0.04,
            depositedUsd: 40,
            closedAt: now - 2000,
          },
        ],
        maxConsecLosses: 2,
        cooldownMs: COOLDOWN_MS,
        minLossUsd: 0.5,
        minLossPct: 0.01,
      }),
    );
    expect(setCalls).toEqual([]);
  });
});
