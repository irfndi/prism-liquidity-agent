/**
 * Regression: a freshly opened below-spot / support-range launch runner
 * (active bin above its waiting band) must not be killed by `[net-bleed]`
 * at ~2 minutes: the first 60s range observation reads 0% time-in-range
 * (inRangeMs=0, trackedRangeMs=60s), which before this fix produced
 * `net 0.00%/day < floor 1%/day` and churned the round-trip Solana fees.
 * Once the 15-minute observation + age grace elapses, a never-filled runner
 * still exits on `[net-bleed]`.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import { positionRangeStatsMetadataKey } from "../engine/range-stats.js";
import { AuditService, DbService } from "../engine/services.js";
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

const POOL = "DipEntryNetBleedPool11111111111111111111111";
const POSITION_ID = "dip-entry-runner-pos";
const MINUTE = 60_000;

async function runDipEntryCycle(opts: {
  readonly positionAgeMs: number;
  readonly trackedRangeMs: number;
}): Promise<ReadonlyArray<DecisionRow>> {
  const now = Date.now();
  const layer = makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({
        address: POOL,
        activeBinId: 5000,
        tvlUsd: 100_000,
        fees24hUsd: 300,
        volume24hUsd: 30_000,
      }),
    }),
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tvlUsd: 100_000,
            fees24hUsd: 300,
            volume24hUsd: 30_000,
          }),
        ),
    },
    configOverrides: {
      watchlistPools: [POOL],
      paperTrading: true,
      scanIntervalMs: MINUTE,
      marketScanRunnerEnabled: true,
      launchRunnerModeEnabled: true,
    },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    const position = makePosition({
      poolAddress: POOL,
      positionId: POSITION_ID,
      positionMode: "launch",
      launchRunner: true,
      launchRunnerSteps: 0,
      launchRunnerAnchorPrice: 150,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      highestValueUsd: null,
      entryPriceUsd: 150,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      timestamp: now - opts.positionAgeMs,
    });
    // Below-spot dip band: active 5000 sits ABOVE [4980, 4990] (makePosition
    // hardcodes centered default bounds, so set the dip band after creation).
    position.lowerBinId = 4980;
    position.upperBinId = 4990;
    yield* db.savePosition(position);
    yield* db.setMetadata(
      positionRangeStatsMetadataKey(POSITION_ID),
      JSON.stringify({
        inRangeMs: 0,
        trackedRangeMs: opts.trackedRangeMs,
        lastObservedAtMs: now - MINUTE,
      }),
    );
    yield* runProgramCycle(program, { fallbackMs: 4_000, requireCycleComplete: true });
    const audit = yield* AuditService;
    return asOwner<ReadonlyArray<DecisionRow>>(yield* audit.getRecentDecisions(100));
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  );
}

describe("[net-bleed] dip-entry launch runner grace", () => {
  it("holds a freshly opened 2-minute below-spot runner instead of exiting it", async () => {
    const decisions = await runDipEntryCycle({
      positionAgeMs: 2 * MINUTE,
      trackedRangeMs: MINUTE,
    });
    const forPosition = decisions.filter((d) => d.poolAddress === POOL);
    const netBleedExit = forPosition.find(
      (d) => d.action === "EXIT" && d.reasoning.includes("[net-bleed]"),
    );
    expect(
      netBleedExit,
      `2-minute dip entry must not be net-bleed-killed: ${JSON.stringify(forPosition)}`,
    ).toBeUndefined();
    expect(
      forPosition.some((d) => d.action === "HOLD"),
      `expected a HOLD decision for the fresh runner: ${JSON.stringify(forPosition)}`,
    ).toBe(true);
    expect(
      forPosition.some((d) => d.action === "EXIT"),
      `fresh dip entry must not exit on any economic gate: ${JSON.stringify(forPosition)}`,
    ).toBe(false);
  }, 20_000);

  it("exits an unfilled below-spot runner on [net-bleed] once age and observation window reach 15 minutes", async () => {
    const decisions = await runDipEntryCycle({
      positionAgeMs: 16 * MINUTE,
      trackedRangeMs: 16 * MINUTE,
    });
    const netBleedExit = decisions.find(
      (d) => d.poolAddress === POOL && d.action === "EXIT" && d.reasoning.includes("[net-bleed]"),
    );
    expect(
      netBleedExit,
      `mature unfilled runner (0% realized time-in-range) should net-bleed-exit: ${JSON.stringify(decisions)}`,
    ).toBeDefined();
    expect(netBleedExit!.reasoning).toContain("0.00%/day < floor 1%/day");
  }, 20_000);
});
