import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  armConsecutiveLossCooldowns,
  armTrailingPnlCooldowns,
} from "../engine/cycle/program-policy.js";
import { poolCooldownWriteFailures } from "../engine/cycle/cycle-support.js";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import type { PoolCooldown } from "../engine/types.js";
import { buildTpLadder, serializeTpLadder } from "../engine/tp-ladder.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makeDb,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const TRAILING_POOL = "CooldownReadFailTrail11111111111111111111111";
const CONSEC_POOL = "CooldownReadFailConsec1111111111111111111111";
const EXIT_POOL = "CooldownReadFailExit1111111111111111111111111";

function tpLadderedPosition() {
  const ladder = buildTpLadder(150, {
    rungs: [0.15],
    fractions: [1],
    invalidationStopPct: 0.1,
  })!;
  return {
    ...makePosition({
      poolAddress: EXIT_POOL,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      // Profitable two-sided position (entry 150, pool 200, wide range) so the
      // `[tp-target]` profit gate sees a positive projected net PnL.
      entryPriceUsd: 150,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      tpLadderJson: serializeTpLadder(ladder.ladder),
      invalidationStopPrice: ladder.invalidationPrice,
    }),
    lowerBinId: 4800,
    upperBinId: 5200,
  };
}

/**
 * Fake DbApi stand-in for the arm sites: reads can be switched to fail,
 * writes are recorded and mutate the fake persisted row.
 */
function fakeCooldownDb(initial: PoolCooldown, state: { failReads: boolean }) {
  let stored = initial;
  const setCalls: PoolCooldown[] = [];
  const db = makeDb({
    getPoolCooldown: () =>
      state.failReads ? Effect.fail(new Error("cooldown read failed")) : Effect.succeed(stored),
    setPoolCooldown: (cooldown) =>
      Effect.sync(() => {
        setCalls.push(cooldown);
        stored = cooldown;
      }),
  });
  return {
    db,
    setCalls,
    stored: () => stored,
  };
}

describe("cooldown arm read failures defer fail-closed (never shrink)", () => {
  beforeEach(() => {
    for (const pool of [TRAILING_POOL, CONSEC_POOL, EXIT_POOL]) {
      poolCooldownWriteFailures.delete(pool);
    }
  });

  afterEach(() => {
    for (const pool of [TRAILING_POOL, CONSEC_POOL, EXIT_POOL]) {
      poolCooldownWriteFailures.delete(pool);
    }
  });

  it("trailing kill-switch arm: a failed read writes nothing, keeps the longer horizon, and latches the ENTER block", async () => {
    const longerUntil = Date.now() + 48 * 3_600_000;
    const state = { failReads: true };
    const fake = fakeCooldownDb(
      {
        poolAddress: TRAILING_POOL,
        cooldownUntil: longerUntil,
        reason: "[pool-pnl-kill-switch] earlier-trip",
        consecutiveOorExits: 3,
      },
      state,
    );
    const closedPositions = [
      { positionId: "a3", poolAddress: TRAILING_POOL, realizedPnlUsd: -8 },
      { positionId: "a2", poolAddress: TRAILING_POOL, realizedPnlUsd: -5 },
      { positionId: "a1", poolAddress: TRAILING_POOL, realizedPnlUsd: -3 },
    ];

    await Effect.runPromise(
      armTrailingPnlCooldowns({
        db: fake.db,
        closedPositions,
        minClosedPositions: 3,
        thresholdUsd: -15,
        cooldownMs: 60_000,
      }),
    );

    expect(fake.setCalls, "no setPoolCooldown may fire on a failed existing-row read").toEqual([]);
    expect(fake.stored().cooldownUntil).toBe(longerUntil);
    expect(fake.stored().consecutiveOorExits).toBe(3);
    expect(poolCooldownWriteFailures.has(TRAILING_POOL)).toBe(true);

    // Reads recover: the readable longer horizon already covers the
    // desired one, so the arm skips (no write needed), the persisted
    // horizon survives verbatim, and the fail-closed latch clears.
    state.failReads = false;
    await Effect.runPromise(
      armTrailingPnlCooldowns({
        db: fake.db,
        closedPositions,
        minClosedPositions: 3,
        thresholdUsd: -15,
        cooldownMs: 60_000,
      }),
    );

    expect(fake.setCalls).toHaveLength(0);
    expect(fake.stored().cooldownUntil).toBe(longerUntil);
    expect(fake.stored().consecutiveOorExits).toBe(3);
    expect(poolCooldownWriteFailures.has(TRAILING_POOL)).toBe(false);

    // A desired horizon beyond the persisted one still arms merged-by-max
    // once reads are healthy (the deferral did not lose the trip).
    await Effect.runPromise(
      armTrailingPnlCooldowns({
        db: fake.db,
        closedPositions,
        minClosedPositions: 3,
        thresholdUsd: -15,
        cooldownMs: 49 * 3_600_000,
      }),
    );
    expect(fake.setCalls).toHaveLength(1);
    expect(fake.stored().cooldownUntil).toBeGreaterThan(longerUntil);
    expect(fake.stored().consecutiveOorExits).toBe(3);
  }, 20_000);

  it("consecutive-loss breaker arm: a failed read writes nothing, keeps the longer horizon, and latches the ENTER block", async () => {
    const longerUntil = Date.now() + 48 * 3_600_000;
    const state = { failReads: true };
    const fake = fakeCooldownDb(
      {
        poolAddress: CONSEC_POOL,
        cooldownUntil: longerUntil,
        reason: "[pool-pnl-kill-switch-consec] earlier-trip",
        consecutiveOorExits: 2,
      },
      state,
    );
    const loss = (positionId: string) => ({
      positionId,
      poolAddress: CONSEC_POOL,
      realizedPnlUsd: -2,
    });
    const closedPositions = [loss("a3"), loss("a2"), loss("a1")];

    await Effect.runPromise(
      armConsecutiveLossCooldowns({
        db: fake.db,
        closedPositions,
        maxConsecLosses: 3,
        cooldownMs: 60_000,
      }),
    );

    expect(fake.setCalls, "no setPoolCooldown may fire on a failed existing-row read").toEqual([]);
    expect(fake.stored().cooldownUntil).toBe(longerUntil);
    expect(fake.stored().consecutiveOorExits).toBe(2);
    expect(poolCooldownWriteFailures.has(CONSEC_POOL)).toBe(true);

    // Reads recover: the readable longer horizon already covers the
    // desired one, so the arm skips and the latch clears (see above).
    state.failReads = false;
    await Effect.runPromise(
      armConsecutiveLossCooldowns({
        db: fake.db,
        closedPositions,
        maxConsecLosses: 3,
        cooldownMs: 60_000,
      }),
    );

    expect(fake.setCalls).toHaveLength(0);
    expect(fake.stored().cooldownUntil).toBe(longerUntil);
    expect(fake.stored().consecutiveOorExits).toBe(2);
    expect(poolCooldownWriteFailures.has(CONSEC_POOL)).toBe(false);

    await Effect.runPromise(
      armConsecutiveLossCooldowns({
        db: fake.db,
        closedPositions,
        maxConsecLosses: 3,
        cooldownMs: 49 * 3_600_000,
      }),
    );
    expect(fake.setCalls).toHaveLength(1);
    expect(fake.stored().cooldownUntil).toBeGreaterThan(longerUntil);
    expect(fake.stored().consecutiveOorExits).toBe(2);
  }, 20_000);

  it("exit cooldown arm: a failed read defers the arm, preserves the seeded longer horizon, and blocks ENTER fail-closed", async () => {
    const state = { failReads: false };
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [EXIT_POOL]: makePool({ address: EXIT_POOL, currentPrice: 200 }),
      }),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ address: EXIT_POOL })) },
      wrapDb: (base) => ({
        getPoolCooldown: (poolAddress: string) =>
          state.failReads
            ? Effect.fail(new Error("cooldown read failed"))
            : base.getPoolCooldown(poolAddress),
      }),
      configOverrides: {
        watchlistPools: [EXIT_POOL],
        takeProfitEnabled: true,
        minReentryCooldownMs: 3_600_000,
        scanIntervalMs: 100,
        maxOpenPositions: 2,
        maxPositionsPerPool: 2,
      },
    });
    const longerUntil = Date.now() + 10 * 3_600_000;
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(tpLadderedPosition());
      yield* db.setPoolCooldown({
        poolAddress: EXIT_POOL,
        cooldownUntil: longerUntil,
        reason: "existing-long-horizon",
        consecutiveOorExits: 3,
      });
      yield* Effect.sync(() => {
        state.failReads = true;
      });
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 4_000 });
      yield* Effect.sync(() => {
        state.failReads = false;
      });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      const cooldown = yield* db.getPoolCooldown(EXIT_POOL);
      return {
        decisions,
        cooldown,
        flagged: poolCooldownWriteFailures.has(EXIT_POOL),
      };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            cooldown: PoolCooldown | null;
            flagged: boolean;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(
      outcome.decisions.some(
        (d) => d.poolAddress === EXIT_POOL && d.action === "EXIT" && d.executed,
      ),
      "the TP close must execute while its cooldown read fails",
    ).toBe(true);
    expect(outcome.cooldown?.cooldownUntil).toBe(longerUntil);
    expect(outcome.cooldown?.reason).toBe("existing-long-horizon");
    expect(outcome.cooldown?.consecutiveOorExits).toBe(3);
    expect(outcome.flagged).toBe(true);
    expect(
      outcome.decisions.some(
        (d) =>
          d.poolAddress === EXIT_POOL &&
          d.action === "ENTER" &&
          d.reasoning.includes("[cooldown-gate] cooldown write failed"),
      ),
      "a deferred cooldown arm must block ENTER fail-closed in-process",
    ).toBe(true);
    expect(
      outcome.decisions.some(
        (d) => d.poolAddress === EXIT_POOL && d.action === "ENTER" && d.executed,
      ),
      "no ENTER may execute while the exit cooldown arm is deferred",
    ).toBe(false);
  }, 20_000);
});
