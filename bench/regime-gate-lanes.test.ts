import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, type MeteoraDatapiApi } from "../engine/services.js";
import {
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  asOwner,
  isScanCycleCompleteLine,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

// Regression: the [regime-gate] herding damper claims it blocks NEW entries
// "every lane", but the hot-window lane has its own raw ENTER admission path
// (`gateHotWindowEntry`), so it must consult the regime gate directly.
describe("regime-gate herding covers the hot-window lane", () => {
  const POOLS = [
    "HerdingPoolA111111111111111111111111111111111",
    "HerdingPoolB111111111111111111111111111111111",
    "HerdingPoolC111111111111111111111111111111111",
    "HerdingPoolD111111111111111111111111111111111",
  ];
  const CAP = 7; // binHistoryCap → herdingMinPoints = min(12, max(6, cap - 1)) = 6
  // Non-constant shared ramp so pairwise correlation is defined (a pure +1
  // per cycle is constant → zero variance → unknown).
  const BIN_PATTERN = [0, 2, 1, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13];

  it("rejects the hot-window ENTER with a [regime-gate] audit row once herding is known", async () => {
    let completedCycles = 0;
    const adapter = makeAdapter(
      Object.fromEntries(POOLS.map((addr) => [addr, makePool({ address: addr })])),
      {
        getPoolState: (addr: string) =>
          Effect.succeed(
            makePool({
              address: addr,
              activeBinId: 5000 + (BIN_PATTERN[completedCycles] ?? completedCycles),
              binStep: 10,
            }),
          ),
      },
    );
    const datapi: MeteoraDatapiApi = {
      getPoolData: (addr: string) =>
        Effect.succeed(
          makeDatapiStats({
            address: addr,
            tvlUsd: 5_000,
            // Only hot once the 4 pools have CAP lockstep bin points, i.e.
            // on the cycle herding becomes known.
            feeTvlRatio1h: completedCycles >= CAP ? 2 : null,
          }),
        ),
    };
    const layer = makeTestLayer({
      adapter,
      datapi,
      configOverrides: {
        watchlistPools: POOLS,
        hotWindowEnabled: true,
        hotWindowEntrySizeUsd: 30,
        minPoolTvlUsd: 50_000,
        paperPortfolioUsd: 10_000,
        scanIntervalMs: 100,
        volatilityLookbackSnapshots: CAP,
        oorRecoveryLookbackCycles: CAP,
        regimeHerdingGateEnabled: true,
      },
    });

    const originalInfo = console.info;
    console.info = (...args: Parameters<typeof console.info>) => {
      if (isScanCycleCompleteLine(args)) completedCycles += 1;
      return originalInfo.apply(console, args);
    };
    try {
      const test = Effect.gen(function* () {
        yield* runProgramCycle(program, { cycles: CAP + 1, fallbackMs: 15_000 });
        const audit = yield* AuditService;
        return yield* audit.getRecentDecisions(300);
      });
      const decisions = await Effect.runPromise(
        asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(
          Effect.provide(test, layer),
        ),
      );
      expect(completedCycles).toBeGreaterThanOrEqual(CAP + 1);
      expect(
        decisions.some(
          (d) =>
            d.poolAddress !== undefined &&
            POOLS.includes(d.poolAddress) &&
            d.reasoning.includes("[regime-gate] cross-pool herding"),
        ),
        "herding block must audit a [regime-gate] rejection for the hot-window candidate",
      ).toBe(true);
      expect(
        decisions.some(
          (d) =>
            d.action === "ENTER" &&
            d.executed &&
            d.poolAddress !== undefined &&
            POOLS.includes(d.poolAddress),
        ),
        "no hot-window ENTER may execute during a known herding block",
      ).toBe(false);
    } finally {
      console.info = originalInfo;
    }
  }, 30_000);
});
