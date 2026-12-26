/**
 * P0-2: win-aware re-entry cooldown + TP re-arm profitability gate.
 *
 * A verified profitable win on a win-eligible exit tag uses the short
 * `WIN_REENTRY_COOLDOWN_MS` instead of the blanket `MIN_REENTRY_COOLDOWN_MS`
 * churn throttle. Losses/unknown PnL, loss-cap/OOR/low-yield trigger cooldowns
 * and losing TP re-arm attempts keep the full floor/trigger cooldown.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import { buildTpLadder, serializeTpLadder } from "../engine/tp-ladder.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const POOL = "WinAwareReentryPool1111111111111111111111111";
const HOUR = 60 * 60 * 1000;
const MIN_REENTRY_MS = 2 * HOUR;
const WIN_REENTRY_MS = 5 * 60 * 1000;

type CooldownRow = {
  readonly cooldownUntil: number;
  readonly reason: string;
  readonly consecutiveOorExits: number;
};

function tpLadder() {
  return buildTpLadder(150, {
    rungs: [0.15],
    fractions: [1],
    invalidationStopPct: 0.1,
  })!;
}

/** Profitable two-sided paper position (entry 150, pool 200, wide range). */
function profitableTpPosition(): PositionRecord {
  const ladder = tpLadder();
  return {
    ...makePosition({
      poolAddress: POOL,
      positionPubKey: null,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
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

/** Flat-mark single-sided-Y shape: price rung hits, projected net PnL is negative. */
function unprofitableTpPosition(): PositionRecord {
  const ladder = tpLadder();
  return makePosition({
    poolAddress: POOL,
    positionPubKey: null,
    depositedUsd: 1_000,
    currentValueUsd: 1_000,
    tpLadderJson: serializeTpLadder(ladder.ladder),
    invalidationStopPrice: ladder.invalidationPrice,
  });
}

function lossCapPosition(): PositionRecord {
  return makePosition({
    poolAddress: POOL,
    positionId: "paper-loss-cap-pos",
    positionPubKey: null,
    timestamp: Date.now() - 3_600_000,
    depositedUsd: 1_000,
    currentValueUsd: 1_000,
    entryPriceUsd: 100,
    entryAmountXUsd: 500,
    entryAmountYUsd: 500,
  });
}

function baseLayer(poolPrice: number, configOverrides: Partial<AppConfig>, datapiFees = 300) {
  return makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({
        address: POOL,
        currentPrice: poolPrice,
        tvlUsd: 100_000,
        fees24hUsd: datapiFees,
      }),
    }),
    datapi: {
      getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, fees24hUsd: datapiFees })),
    },
    configOverrides: {
      watchlistPools: [POOL],
      takeProfitEnabled: true,
      minReentryCooldownMs: MIN_REENTRY_MS,
      winReentryCooldownMs: WIN_REENTRY_MS,
      winReentryMinNetUsd: 0.05,
      maxOpenPositions: 1,
      maxPositionsPerPool: 2,
      ...configOverrides,
    },
  });
}

async function runExit(
  layer: ReturnType<typeof baseLayer>,
  position: PositionRecord,
): Promise<{
  decisions: ReadonlyArray<DecisionRow>;
  cooldown: CooldownRow | null;
  stamp: string | null;
  armedAt: number;
}> {
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(position);
    const armedAt = Date.now();
    yield* runProgramCycle(program, { fallbackMs: 5_000 });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(200);
    const cooldown = yield* db.getPoolCooldown(POOL).pipe(Effect.catch(() => Effect.succeed(null)));
    const stamp = yield* db
      .getMetadata(`tp_rearm:${POOL}`)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    return { decisions, cooldown, stamp, armedAt };
  });
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          decisions: ReadonlyArray<DecisionRow>;
          cooldown: CooldownRow | null;
          stamp: string | null;
          armedAt: number;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
}

describe("win-aware re-entry cooldown (E2E)", () => {
  it("profitable TP exit arms the short win-aware cooldown instead of the 2h floor", async () => {
    const layer = baseLayer(200, {});
    const outcome = await runExit(layer, profitableTpPosition());
    const exit = outcome.decisions.find(
      (d) => d.poolAddress === POOL && d.action === "EXIT" && d.executed,
    );
    expect(exit?.reasoning).toContain("[tp-target]");
    expect(outcome.cooldown, "profitable exit must arm a cooldown").not.toBeNull();
    const horizonMs = (outcome.cooldown?.cooldownUntil ?? 0) - outcome.armedAt;
    expect(horizonMs).toBeGreaterThanOrEqual(WIN_REENTRY_MS);
    expect(horizonMs).toBeLessThanOrEqual(WIN_REENTRY_MS + 10_000);
    expect(horizonMs).toBeLessThan(MIN_REENTRY_MS);
    expect(outcome.cooldown?.reason).toContain("win-aware");
  }, 20_000);

  it("profitable TP exit with TP_REARM_ENABLED stamps re-arm and skips the cooldown", async () => {
    const layer = baseLayer(200, { tpRearmEnabled: true });
    const outcome = await runExit(layer, profitableTpPosition());
    const exit = outcome.decisions.find(
      (d) => d.poolAddress === POOL && d.action === "EXIT" && d.executed,
    );
    expect(exit?.reasoning).toContain("[tp-target]");
    expect(outcome.stamp, "profitable TP exit must stamp the re-arm window").not.toBeNull();
    expect(outcome.cooldown, "TP re-arm replaces the cooldown").toBeNull();
  }, 20_000);

  it("losing TP exit (profit gate disabled) never arms TP re-arm and keeps the full churn floor", async () => {
    const layer = baseLayer(200, { takeProfitMinNetUsd: 0, tpRearmEnabled: true });
    const outcome = await runExit(layer, unprofitableTpPosition());
    const exit = outcome.decisions.find(
      (d) => d.poolAddress === POOL && d.action === "EXIT" && d.executed,
    );
    expect(exit?.reasoning).toContain("[tp-target]");
    expect(outcome.stamp, "a losing TP exit must never arm the re-arm bypass").toBeNull();
    expect(outcome.cooldown, "a losing TP exit must still arm the normal cooldown").not.toBeNull();
    const horizonMs = (outcome.cooldown?.cooldownUntil ?? 0) - outcome.armedAt;
    expect(horizonMs).toBeGreaterThanOrEqual(MIN_REENTRY_MS);
    expect(horizonMs).toBeLessThanOrEqual(MIN_REENTRY_MS + 10_000);
    expect(outcome.cooldown?.reason).toContain("churn throttle");
  }, 20_000);

  it("loss-cap cooldown is never shortened even when WIN_REENTRY_COOLDOWN_MS=0", async () => {
    const lossCapCooldownMs = 6 * HOUR;
    const layer = baseLayer(50, {
      takeProfitEnabled: false,
      maxPositionLossPct: 0.35,
      trailingStopConfirmCycles: 99,
      winReentryCooldownMs: 0,
      lossCapCooldownMs,
    });
    const outcome = await runExit(layer, lossCapPosition());
    const exit = outcome.decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "EXIT" &&
        d.reasoning.includes("[position-loss-cap]"),
    );
    expect(exit?.executed).toBe(true);
    expect(outcome.cooldown?.reason).toBe("Loss-cap exit");
    const horizonMs = (outcome.cooldown?.cooldownUntil ?? 0) - outcome.armedAt;
    expect(horizonMs).toBeGreaterThanOrEqual(lossCapCooldownMs);
    expect(horizonMs).toBeLessThanOrEqual(lossCapCooldownMs + 10_000);
  }, 20_000);
});
