import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import { AuditService, DbService } from "../engine/services.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

const POOL = "PoolLaunchNetGate1111111111111111111111111111";

function launchPool() {
  return makePool({
    address: POOL,
    tokenYSymbol: "MEME",
    tvlUsd: 100_000,
    fees24hUsd: 5_000,
    volume24hUsd: 500_000,
  });
}

async function runLaunchCycle(maxEntrySizePct: number | undefined): Promise<{
  readonly positions: ReadonlyArray<PositionRecord>;
  readonly decisions: ReadonlyArray<{
    action: string;
    executed: boolean;
    reasoning: string | null;
    poolAddress: string;
  }>;
}> {
  const baseConfigOverrides = {
    watchlistPools: [POOL],
    paperTrading: true,
    paperPortfolioUsd: 10_000,
    autoUpdate: false,
    scanIntervalMs: 600_000,
    maxPositionsPerPool: 2,
    maxOpenPositions: 5,
    minPoolTvlUsd: 10_000,
    marketScanEnabled: false,
    marketScanRunnerEnabled: true,
    marketScanRunnerMinFeeApr: 500,
    marketScanRunnerConfirmCycles: 1,
    // Fixed claim/convert cost: at $100 notional the runner clears the 1%
    // daily net floor; scaled down to $1 it does not.
    feeCaptureHarvestCostUsd: 10,
  } satisfies Partial<AppConfig>;
  const configOverrides: Partial<AppConfig> =
    maxEntrySizePct === undefined
      ? baseConfigOverrides
      : { ...baseConfigOverrides, maxEntrySizePct };
  const layer = makeTestLayer({
    adapter: makeAdapter({ [POOL]: launchPool() }),
    datapi: {
      getPoolData: (addr: string) =>
        Effect.succeed(
          addr === POOL
            ? makeDatapiStats({
                address: POOL,
                tvlUsd: 100_000,
                fees24hUsd: 5_000,
                volume24hUsd: 500_000,
                tokenXFreezeAuthorityDisabled: true,
                tokenYFreezeAuthorityDisabled: true,
              })
            : null,
        ),
    },
    configOverrides,
  });
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program, { fallbackMs: 3_500 });
    const db = yield* DbService;
    const audit = yield* AuditService;
    const positions = yield* db.getAllPositions();
    const decisions = yield* audit.getRecentDecisions(300);
    return { positions, decisions };
  });
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          positions: ReadonlyArray<PositionRecord>;
          decisions: ReadonlyArray<{
            action: string;
            executed: boolean;
            reasoning: string | null;
            poolAddress: string;
          }>;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
}

describe("launch entry net-yield gate respects MAX_ENTRY_SIZE_PCT", () => {
  beforeEach(() => {
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(0);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({}, { status: 404 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(2_100);
  });

  it("blocks a launch entry that passes pre-cap but turns negative-net after the percentage cap", async () => {
    const uncapped = await runLaunchCycle(undefined);
    const uncappedEnters = uncapped.decisions.filter(
      (d) => d.action === "ENTER" && d.executed && d.poolAddress === POOL,
    );
    expect(uncappedEnters).toHaveLength(1);
    expect(uncappedEnters[0]!.reasoning).toContain("Launch:");
    expect(uncapped.positions).toHaveLength(1);
    expect(uncapped.positions[0]!.depositedUsd).toBe(100);
    expect(uncapped.positions[0]!.positionMode).toBe("launch");

    // 0.01% of $10k = $1 cap; the pre-cap $100 ticket passed the net gate,
    // but the capped $1 ticket cannot cover the fixed harvest cost.
    const capped = await runLaunchCycle(0.0001);
    const cappedEnters = capped.decisions.filter(
      (d) => d.action === "ENTER" && d.executed && d.poolAddress === POOL,
    );
    expect(cappedEnters).toHaveLength(0);
    expect(capped.positions).toHaveLength(0);
    const netGate = capped.decisions.filter(
      (d) => d.poolAddress === POOL && (d.reasoning ?? "").includes("[entry-net-gate]"),
    );
    expect(netGate).toHaveLength(1);
    expect(netGate[0]!.executed).toBe(false);
    expect(netGate[0]!.reasoning).toContain("net 0.00%/day < floor 1%/day");
  }, 30_000);

  it("re-evaluates the runner net gate after the planned-range depth cap shrinks the ticket", async () => {
    // Runner dip band at active −128 ±5 = 4867..4877 holds $110 of depth
    // (11 × $10) -> 15% cap $16.50, above the $10 floor but far below the
    // $100 launch ticket whose net gate passed. The symmetric active band
    // around 4975..5025 holds $5,100 so launch sizing is not capped there.
    const depthBins = {
      lowerBinId: 4860,
      upperBinId: 5030,
      bins: Array.from({ length: 171 }, (_, i) => {
        const binId = 4860 + i;
        const inSymmetricBand = binId >= 4975 && binId <= 5025;
        const inDipBand = binId >= 4867 && binId <= 4877;
        return {
          binId,
          price: 100,
          reserveX: inSymmetricBand ? 1_000_000_000n : inDipBand ? 100_000_000n : 0n,
          reserveY: 0n,
          liquiditySupply: 1_000_000_000n,
        };
      }),
      activeBinId: 5000,
      binStep: 10,
      reservesKnown: true,
    };

    async function runDepthCycle(depthFraction: number) {
      const layer = makeTestLayer({
        adapter: makeAdapter(
          {
            [POOL]: makePool({
              address: POOL,
              tokenYSymbol: "MEME",
              tvlUsd: 100_000,
              fees24hUsd: 5_000,
              volume24hUsd: 500_000,
              tokenXPriceUsd: 100,
              tokenYPriceUsd: 1,
            }),
          },
          { getBinArray: () => Effect.succeed(depthBins) },
        ),
        datapi: {
          getPoolData: (addr: string) =>
            Effect.succeed(
              addr === POOL
                ? makeDatapiStats({
                    address: POOL,
                    tvlUsd: 100_000,
                    fees24hUsd: 5_000,
                    volume24hUsd: 500_000,
                    tokenXFreezeAuthorityDisabled: true,
                    tokenYFreezeAuthorityDisabled: true,
                  })
                : null,
            ),
        },
        configOverrides: {
          watchlistPools: [POOL],
          paperTrading: true,
          paperPortfolioUsd: 10_000,
          autoUpdate: false,
          scanIntervalMs: 600_000,
          maxPositionsPerPool: 2,
          maxOpenPositions: 5,
          minPoolTvlUsd: 10_000,
          marketScanEnabled: false,
          marketScanRunnerEnabled: true,
          marketScanRunnerMinFeeApr: 500,
          marketScanRunnerConfirmCycles: 1,
          launchRunnerModeEnabled: true,
          entrySizeActiveBinDepthFraction: depthFraction,
          feeCaptureHarvestCostUsd: 50,
        },
      });
      const test = Effect.gen(function* () {
        yield* runProgramCycle(program, { fallbackMs: 3_500 });
        const db = yield* DbService;
        const audit = yield* AuditService;
        const positions = yield* db.getAllPositions();
        const decisions = yield* audit.getRecentDecisions(300);
        return { positions, decisions };
      });
      return Effect.runPromise(
        asOwner<
          Effect.Effect<
            {
              positions: ReadonlyArray<PositionRecord>;
              decisions: ReadonlyArray<{
                action: string;
                executed: boolean;
                reasoning: string | null;
                poolAddress: string;
              }>;
            },
            Error,
            never
          >
        >(Effect.provide(test, layer)),
      );
    }

    const uncapped = await runDepthCycle(0);
    const uncappedEnters = uncapped.decisions.filter(
      (d) => d.action === "ENTER" && d.executed && d.poolAddress === POOL,
    );
    expect(uncappedEnters, stringifySafe(uncapped.decisions)).toHaveLength(1);
    expect(uncapped.positions[0]!.depositedUsd).toBe(100);

    const capped = await runDepthCycle(0.15);
    const cappedEnters = capped.decisions.filter(
      (d) => d.action === "ENTER" && d.executed && d.poolAddress === POOL,
    );
    expect(cappedEnters).toHaveLength(0);
    expect(capped.positions).toHaveLength(0);
    expect(
      capped.decisions.some((d) => d.poolAddress === POOL && d.reasoning?.includes("[min-ticket]")),
    ).toBe(false);
    const netGate = capped.decisions.filter(
      (d) => d.poolAddress === POOL && (d.reasoning ?? "").includes("[entry-net-gate]"),
    );
    expect(netGate).toHaveLength(1);
    expect(netGate[0]!.executed).toBe(false);
  }, 30_000);
});
