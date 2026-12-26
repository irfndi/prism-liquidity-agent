import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import { poolCooldownWriteFailures } from "../engine/cycle/cycle-support.js";
import { buildTpLadder, serializeTpLadder } from "../engine/tp-ladder.js";
import {
  makePool,
  makePosition,
  makeTestLayer,
  makeAdapter,
  makeDatapiStats,
  asOwner,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const POOL = "CooldownWritePool1111111111111111111111111111";

function tpLadderedPosition() {
  const ladder = buildTpLadder(150, {
    rungs: [0.15],
    fractions: [1],
    invalidationStopPct: 0.1,
  })!;
  return {
    ...makePosition({
      poolAddress: POOL,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      // Profitable two-sided position (entry 150, pool 200, wide range) so the
      // `[tp-target]` profit gate and profitable-win TP re-arm qualify.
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

function adapterForPool() {
  return makeAdapter({ [POOL]: makePool({ address: POOL, currentPrice: 200 }) });
}

describe("exit cooldown write failures fail closed", () => {
  beforeEach(() => {
    poolCooldownWriteFailures.delete(POOL);
  });

  afterEach(() => {
    poolCooldownWriteFailures.delete(POOL);
  });

  it("persists no cooldown when setPoolCooldown fails and keeps blocking ENTER for the process", async () => {
    const layer = makeTestLayer({
      adapter: adapterForPool(),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL })) },
      wrapDb: () => ({
        setPoolCooldown: () => Effect.fail(new Error("cooldown write failed")),
      }),
      configOverrides: {
        watchlistPools: [POOL],
        takeProfitEnabled: true,
        minReentryCooldownMs: 3_600_000,
        scanIntervalMs: 100,
        maxOpenPositions: 2,
        maxPositionsPerPool: 2,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(tpLadderedPosition());
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 4_000 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      const cooldown = yield* db
        .getPoolCooldown(POOL)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return {
        decisions,
        cooldown,
        flagged: poolCooldownWriteFailures.has(POOL),
      };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            cooldown: unknown;
            flagged: boolean;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    const exit = outcome.decisions.find(
      (d) => d.poolAddress === POOL && d.action === "EXIT" && d.executed,
    );
    expect(exit, "the TP close must execute and attempt to arm the cooldown").toBeDefined();
    expect(outcome.cooldown).toBeNull();
    expect(outcome.flagged).toBe(true);
    expect(
      outcome.decisions.some(
        (d) =>
          d.poolAddress === POOL &&
          d.action === "ENTER" &&
          d.reasoning.includes("[cooldown-gate] cooldown write failed"),
      ),
      "a failed cooldown write must block ENTER fail-closed in-process",
    ).toBe(true);
    expect(
      outcome.decisions.some((d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed),
      "no ENTER may execute on a pool whose cooldown write failed",
    ).toBe(false);
  }, 20_000);

  it("falls back to the normal exit cooldown when the TP re-arm stamp write fails", async () => {
    const layer = makeTestLayer({
      adapter: adapterForPool(),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL })) },
      wrapDb: (base) => ({
        setMetadata: (key: string, value: string) => {
          if (key === `tp_rearm:${POOL}`) return Effect.fail(new Error("metadata write failed"));
          return base.setMetadata(key, value);
        },
      }),
      configOverrides: {
        watchlistPools: [POOL],
        takeProfitEnabled: true,
        tpRearmEnabled: true,
        minReentryCooldownMs: 3_600_000,
        maxOpenPositions: 1,
        maxPositionsPerPool: 2,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(tpLadderedPosition());
      yield* runProgramCycle(program, { fallbackMs: 2_000 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      const cooldown = yield* db
        .getPoolCooldown(POOL)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const stamp = yield* db
        .getMetadata(`tp_rearm:${POOL}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { decisions, cooldown, stamp };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            cooldown: { readonly reason?: string } | null;
            stamp: string | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(
      outcome.decisions.some((d) => d.poolAddress === POOL && d.action === "EXIT" && d.executed),
    ).toBe(true);
    expect(outcome.stamp).toBeNull();
    expect(
      outcome.cooldown,
      "a failed TP re-arm stamp must fall back to the normal exit cooldown, not skip it",
    ).not.toBeNull();
  }, 20_000);
});
