/** Economic-exit maturity gate (forensics-driven): the fee/IL and
 * yield-regression EXITs must not fire before fees can accrue — the paper
 * forensics showed 33-minute median holds exiting at a loss on temporary IL
 * that reversed, arming cooldowns that starved the ENTER lane. Capital-
 * protection exits stay age-free. */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import {
  makeTestLayer,
  makeAdapter,
  makeDatapiStats,
  asOwner,
  runProgramCycle,
} from "./helpers.js";
import { makePool, makePosition } from "./helpers.js";
import { AuditService, DbService } from "../engine/services.js";
import type { AppConfig } from "../engine/config-service.js";

const POOL = "MaturityPool1111111111111111111111111111111111111";
const POS_ID = "maturity-pos";

interface DecisionRow {
  action: string;
  reasoning: string;
  confidence: number;
  executed: boolean;
}

function makeConfigOverrides(opts: {
  minYieldExitAgeMs?: number;
  minRebalanceIntervalMs?: number;
}): Partial<AppConfig> {
  let overrides: Partial<AppConfig> = {
    paperTrading: false,
    scanIntervalMs: 300,
    watchlistPools: [POOL],
  };
  if (opts.minYieldExitAgeMs !== undefined) {
    overrides = { ...overrides, minYieldExitAgeMs: opts.minYieldExitAgeMs };
  }
  if (opts.minRebalanceIntervalMs !== undefined) {
    overrides = { ...overrides, minRebalanceIntervalMs: opts.minRebalanceIntervalMs };
  }
  return overrides;
}

function makeLayer(opts: {
  positionAgeMs: number;
  minYieldExitAgeMs?: number;
  minRebalanceIntervalMs?: number;
  lastRebalanceAt?: number;
}) {
  return makeTestLayer({
    adapter: makeAdapter(
      { [POOL]: makePool({ address: POOL, tvlUsd: 100_000, fees24hUsd: 300 }) },
      {
        getAllWalletPositions: () =>
          Effect.succeed([
            { positionPubKey: POS_ID, poolAddress: POOL, lowerBinId: 4990, upperBinId: 5010 },
          ]),
      },
    ),
    configOverrides: makeConfigOverrides(opts),
    datapi: {
      getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, fees24hUsd: 300 })),
    },
  });
}

async function runCycle(
  opts: {
    positionAgeMs: number;
    minYieldExitAgeMs?: number;
    minRebalanceIntervalMs?: number;
    lastRebalanceAt?: number;
  },
  done: (decisions: ReadonlyArray<DecisionRow>) => boolean = (decisions) => decisions.length > 0,
) {
  const layer = makeLayer(opts);
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    // Seed a previous snapshot at a far price AND an established window: the
    // fee/IL estimate uses the price-drift path (previous 100 -> current 150
    // = 50% move), producing a large estimated IL and a fee/IL ratio well
    // below 0.5 with fees at $1. The seed sits 2h back so the window spans
    // past MIN_FEE_WINDOW_SPAN_MS (1h) — a 5-min seed would fall through to
    // the stable binStep proxy and the ratio would pin high, never exiting.
    yield* db.saveSnapshot({
      poolAddress: POOL,
      timestamp: Date.now() - 7_200_000,
      activeBinId: 4900,
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 30,
      currentPrice: 100,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      binArray: {
        lowerBinId: 4980,
        upperBinId: 5020,
        bins: [],
        activeBinId: 5000,
      },
    });
    yield* db.savePosition(
      makePosition({
        poolAddress: POOL,
        positionPubKey: POS_ID,
        timestamp: Date.now() - opts.positionAgeMs,
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        ...(opts.lastRebalanceAt !== undefined
          ? { lastRebalanceAt: opts.lastRebalanceAt }
          : undefined),
      }),
    );
    // Decision-driven wait: a fixed sleep races the scan loop under parallel
    // load (the 2026-11-26 flake). `raceFirst` runs the loop against a poller
    // that resolves as soon as the caller's condition holds, and interrupts
    // the loop — no leaked fiber, no fixed budget on the happy path.
    const audit = yield* AuditService;
    const waitForDecision = Effect.gen(function* () {
      for (let attempt = 0; attempt < 240; attempt += 1) {
        const rows = asOwner<ReadonlyArray<DecisionRow>>(yield* audit.getRecentDecisions(200));
        if (done(rows)) return true;
        yield* Effect.sleep(50);
      }
      return true;
    });
    // `program` may finish after a single cycle, so this race is a WAIT, not
    // the result source: whichever arm ends first, the audit trail below is
    // the single source of truth.
    yield* Effect.raceFirst(program, waitForDecision);
    const decisions = yield* audit.getRecentDecisions(200);
    return asOwner<ReadonlyArray<DecisionRow>>(decisions);
  });
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return (await Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  )) as ReadonlyArray<DecisionRow>;
}
describe("economic-exit maturity gate", () => {
  it("an immature position (33-min hold, fee/IL < 0.5) does NOT exit", async () => {
    const decisions = await runCycle({ positionAgeMs: 33 * 60_000 });
    const feeIlExit = decisions.find((d) => d.reasoning.includes("Fee/IL ratio"));
    expect(feeIlExit, "fee/IL exit must not fire before fees can accrue").toBeUndefined();
  }, 15_000);

  it("a mature position (13h hold) with fee/IL < 0.5 DOES exit", async () => {
    const decisions = await runCycle({ positionAgeMs: 13 * 3_600_000 }, (rows) =>
      rows.some((d) => d.reasoning.includes("Fee/IL ratio")),
    );
    const feeIlExit = decisions.find((d) => d.reasoning.includes("Fee/IL ratio"));
    expect(feeIlExit, "a mature low-yield position should exit").toBeDefined();
    expect(feeIlExit?.confidence).toBe(0.75);
    expect(feeIlExit?.reasoning.startsWith("[fee-il]")).toBe(true);
  }, 15_000);

  it("a config override can keep the gate open (minYieldExitAgeMs=0)", async () => {
    const decisions = await runCycle({ positionAgeMs: 60_000, minYieldExitAgeMs: 0 }, (rows) =>
      rows.some((d) => d.reasoning.includes("Fee/IL ratio")),
    );
    const feeIlExit = decisions.find((d) => d.reasoning.includes("Fee/IL ratio"));
    expect(feeIlExit, "explicitly zero age floor restores legacy behavior").toBeDefined();
  }, 15_000);

  it("§10.3 exit-vs-rebalance ordering: a mature economic exit is never blocked by the rebalance dwell", async () => {
    // The rebalance dwell (T1-5) can be far longer than the exit maturity
    // (T1-3) at the same measured fee rate. Capital protection owns its own
    // gate: an EXIT must fire even when MIN_REBALANCE_INTERVAL_MS is unmet.
    const decisions = await runCycle(
      {
        positionAgeMs: 13 * 3_600_000,
        minRebalanceIntervalMs: 7 * 24 * 3_600_000,
        lastRebalanceAt: Date.now(),
      },
      (rows) => rows.some((d) => d.reasoning.includes("Fee/IL ratio")),
    );
    const feeIlExit = decisions.find((d) => d.reasoning.includes("Fee/IL ratio"));
    expect(feeIlExit, "exit must not be gated by the rebalance dwell").toBeDefined();
    expect(feeIlExit?.action).toBe("EXIT");
    expect(feeIlExit?.reasoning.startsWith("[fee-il]")).toBe(true);
  }, 15_000);

  it("capital-protection exits stay age-free (trailing stop fires on an immature position)", async () => {
    // Immature position WITH a real 33% drawdown (peak 1500 vs 1000): the
    // trailing stop must fire despite the age gate — capital protection is
    // never delayed by MIN_YIELD_EXIT_AGE_MS.
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: makePool({ address: POOL, tvlUsd: 100_000, fees24hUsd: 300 }) },
        {
          getAllWalletPositions: () =>
            Effect.succeed([
              { positionPubKey: POS_ID, poolAddress: POOL, lowerBinId: 4990, upperBinId: 5010 },
            ]),
        },
      ),
      configOverrides: {
        paperTrading: false,
        scanIntervalMs: 300,
        watchlistPools: [POOL],
        trailingStopConfirmCycles: 2,
      },
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, fees24hUsd: 300 })),
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.saveSnapshot({
        poolAddress: POOL,
        timestamp: Date.now() - 300_000,
        activeBinId: 4900,
        tvlUsd: 100_000,
        volume24hUsd: 30_000,
        fees24hUsd: 300,
        apr: 30,
        currentPrice: 100,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
      });
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: POS_ID,
          timestamp: Date.now() - 60_000, // immature
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          highestValueUsd: 1_500, // 33% drawdown
        }),
      );
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 6_000 }); // wait for the second confirm cycle
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return asOwner<ReadonlyArray<DecisionRow>>(decisions);
    });
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const decisions = (await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    )) as ReadonlyArray<DecisionRow>;
    const trailing = decisions.find((d) => d.reasoning.includes("[trailing-stop]"));
    expect(
      trailing,
      "trailing stop must fire on an immature position — capital protection is age-free",
    ).toBeDefined();
    // And the fee/IL exit still does NOT fire immature.
    const feeIlExit = decisions.find((d) => d.reasoning.includes("Fee/IL ratio"));
    expect(feeIlExit).toBeUndefined();
  }, 30_000);

  it("position-loss-cap EXIT fires age-free when mark PnL breaches the floor", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: makePool({ address: POOL, tvlUsd: 100_000, fees24hUsd: 300 }) },
        {
          getAllWalletPositions: () =>
            Effect.succeed([
              { positionPubKey: POS_ID, poolAddress: POOL, lowerBinId: 4990, upperBinId: 5010 },
            ]),
          // Live mark after refresh — keep the −50% drawdown the loss cap needs.
          getPositionValueUsd: () => Effect.succeed(50),
        },
      ),
      configOverrides: {
        paperTrading: false,
        scanIntervalMs: 300,
        watchlistPools: [POOL],
        maxPositionLossPct: 0.35,
        trailingStopConfirmCycles: 99,
      },
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, fees24hUsd: 300 })),
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: POS_ID,
          timestamp: Date.now() - 60_000,
          depositedUsd: 100,
          currentValueUsd: 50,
          highestValueUsd: 50,
          cumulativeFeesClaimedUsd: 0,
        }),
      );
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(200);
    });
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const decisions = (await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    )) as ReadonlyArray<DecisionRow>;
    const lossCap = decisions.find((d) => d.reasoning.includes("[position-loss-cap]"));
    expect(lossCap, "left-tail hard stop must fire age-free").toBeDefined();
    expect(lossCap?.action).toBe("EXIT");
    expect(lossCap?.confidence).toBe(1);
  }, 15_000);

  it("arms the longer loss-cap pool cooldown after a loss-cap EXIT", async () => {
    const LOSS_CAP_COOLDOWN_MS = 6 * 60 * 60 * 1000;
    const MIN_REENTRY_COOLDOWN_MS = 60 * 60 * 1000;
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: makePool({
          address: POOL,
          tvlUsd: 100_000,
          fees24hUsd: 300,
          currentPrice: 50,
          timestamp: Date.now(),
        }),
      }),
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, fees24hUsd: 300 })),
      },
      configOverrides: {
        paperTrading: true,
        scanIntervalMs: 300,
        watchlistPools: [POOL],
        maxPositionLossPct: 0.35,
        trailingStopConfirmCycles: 99,
        minReentryCooldownMs: MIN_REENTRY_COOLDOWN_MS,
        lossCapCooldownMs: LOSS_CAP_COOLDOWN_MS,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionId: "paper-loss-cap-pos",
          positionPubKey: null,
          timestamp: Date.now() - 3_600_000,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          // Entry at 100, pool now at 50: the paper mark breaches the 35% cap.
          entryPriceUsd: 100,
          entryAmountXUsd: 500,
          entryAmountYUsd: 500,
        }),
      );
      const armedAt = Date.now();
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 5_000 });
      const cooldown = yield* db
        .getPoolCooldown(POOL)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { cooldown, armedAt };
    });
    const { cooldown, armedAt } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          { cooldown: { cooldownUntil: number; reason: string } | null; armedAt: number },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(cooldown, "a loss-cap exit must arm a pool cooldown").not.toBeNull();
    expect(cooldown?.reason).toBe("Loss-cap exit");
    const horizonMs = (cooldown?.cooldownUntil ?? 0) - armedAt;
    // The loss-cap duration governs, not the 1h generic churn throttle.
    expect(horizonMs).toBeGreaterThan(MIN_REENTRY_COOLDOWN_MS);
    expect(horizonMs).toBeLessThanOrEqual(LOSS_CAP_COOLDOWN_MS + 5_000);
  }, 30_000);
});
