import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import {
  DEFAULT_HOURLY_OHLCV_LIMIT,
  DEFAULT_MINUTE_OHLCV_LIMIT,
} from "../engine/gecko-ohlcv-service.js";
import { DiscoveredStatsCache } from "../engine/discovered-stats-cache.js";
import {
  DbService,
  type AdapterApi,
  type DiscoveredPool,
  type JsonValue,
  type MeteoraDatapiApi,
  type TokenMetadataHint,
} from "../engine/services.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const LAUNCH_MINT = "LaunchMint1111111111111111111111111111111111";

function makeLaunchRow(address: string): DiscoveredPool {
  return {
    address,
    tvlUsd: 300_000,
    volume24hUsd: 900_000,
    fees24hUsd: 2_400,
    apr: 60,
    binStep: 100,
    volume1hUsd: 100_000,
    feeYield1hPct: 5,
    baseFeePct: 2,
    feeYieldWindows: { "1h": 0.05, "24h": 0.016 },
    volumeWindows: { "1h": 100_000, "24h": 900_000 },
    isBlacklisted: false,
    createdAtMs: Date.now() - 3_600_000,
    tokenX: SOL_MINT,
    tokenY: LAUNCH_MINT,
    tokenXSymbol: "SOL",
    tokenYSymbol: "LAUNCH",
    tokenXDecimals: 9,
    tokenYDecimals: 6,
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
  };
}

describe("BR22 launch-radar discovered-row reuse", () => {
  it("reuses launch rows for positionless pools and still fetches fresh detail for held pools", async () => {
    const positionlessPool = "LaunchPositionless11111111111111111111111111";
    const heldPool = "LaunchHeld1111111111111111111111111111111111";
    const detailCalls: string[] = [];
    const hydrated: TokenMetadataHint[] = [];
    const poolStateOptions: Array<{
      readonly address: string;
      readonly skipStats: boolean | undefined;
    }> = [];

    const datapi: MeteoraDatapiApi = {
      getPoolData: (address: string) =>
        Effect.sync(() => {
          detailCalls.push(address);
          return makeDatapiStats({
            address,
            tvlUsd: 300_000,
            volume24hUsd: 900_000,
            fees24hUsd: 2_400,
            apr: 60,
            feeTvlRatio1h: 0.05,
            tokenXMint: SOL_MINT,
            tokenYMint: LAUNCH_MINT,
            tokenXSymbol: "SOL",
            tokenYSymbol: "LAUNCH",
            tokenXDecimals: 9,
            tokenYDecimals: 6,
          });
        }),
    };

    const baseAdapter = makeAdapter(
      {
        [positionlessPool]: makePool({
          address: positionlessPool,
          tokenX: SOL_MINT,
          tokenY: LAUNCH_MINT,
          tokenXSymbol: "SOL",
          tokenYSymbol: "LAUNCH",
          binStep: 100,
          tvlUsd: 300_000,
        }),
        [heldPool]: makePool({
          address: heldPool,
          tokenX: SOL_MINT,
          tokenY: LAUNCH_MINT,
          tokenXSymbol: "SOL",
          tokenYSymbol: "LAUNCH",
          binStep: 100,
          tvlUsd: 300_000,
        }),
      },
      {
        discoverHotPools: () =>
          Effect.succeed([makeLaunchRow(positionlessPool), makeLaunchRow(heldPool)]),
      },
    );
    const adapter: AdapterApi = {
      ...baseAdapter,
      hydrateTokenMetadata: (entries) =>
        Effect.sync(() => {
          hydrated.push(...entries);
        }),
      getPoolState: (address, opts) =>
        Effect.sync(() => {
          poolStateOptions.push({ address, skipStats: opts?.skipStats });
        }).pipe(Effect.andThen(baseAdapter.getPoolState(address, opts))),
    };

    const layer = makeTestLayer({
      adapter,
      datapi,
      configOverrides: {
        watchlistPools: [],
        paperTrading: true,
        launchScanEnabled: true,
        launchExecutionEnabled: true,
        launchScanRefreshIntervalMs: 120_000,
        taGateEnabled: false,
        // Reject local ENTER gates after stats resolution; this test only
        // exercises the stats/detail and metadata-hydration path.
        minFeeIlRatio: 999,
      },
    });

    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(
              makePosition({
                poolAddress: heldPool,
                timestamp: Date.now() - 10 * 60_000,
              }),
            );
            yield* runProgramCycle(program, { fallbackMs: 4_000 });
          }),
          layer,
        ),
      ),
    );

    // Positionless launch pool reused the fresh radar row — zero detail GETs.
    expect(detailCalls.filter((address) => address === positionlessPool)).toEqual([]);
    // Held launch pool still fetched fresh per-pool detail.
    expect(detailCalls.filter((address) => address === heldPool)).toHaveLength(1);
    // The reused row also hydrated adapter token metadata before getPoolState.
    expect(hydrated).toContainEqual({
      mint: LAUNCH_MINT,
      symbol: "LAUNCH",
      decimals: 6,
    });
    expect(poolStateOptions.find((entry) => entry.address === positionlessPool)?.skipStats).toBe(
      true,
    );
  }, 15_000);

  it("bounds launch rows by the launch refresh interval and keeps market rows separate", () => {
    const cache = new DiscoveredStatsCache();
    const launchRow = makeLaunchRow("CacheLaunchPool1111111111111111111111111111");
    const marketRow = makeLaunchRow("CacheMarketPool1111111111111111111111111111");
    const t0 = 1_800_000_000_000;
    cache.replaceSource("market", [marketRow], t0, 1_800_000);
    cache.replaceSource("launch", [launchRow], t0, 120_000);

    expect(cache.getFresh(launchRow.address, t0 + 119_999)?.source).toBe("launch");
    expect(cache.getFresh(launchRow.address, t0 + 120_000)).toBeUndefined();
    expect(cache.getFresh(marketRow.address, t0 + 120_000)?.source).toBe("market");
    expect(cache.getFresh(marketRow.address, t0 + 1_800_000)).toBeUndefined();
  });
});

function jsonBytes(value: JsonValue): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

describe("BR byte-savings measurements", () => {
  it("measures exact trimmed Gecko intraday response bytes", () => {
    const base = 1_800_000_000;
    const makeGeckoBody = (count: number, stepSec: number) => ({
      data: {
        id: "pool",
        type: "ohlcv_request_response",
        attributes: {
          ohlcv_list: Array.from({ length: count }, (_, i) => [
            base - i * stepSec,
            0.043808700040646194,
            0.04391338004930444,
            0.04306529366056049,
            0.0432089334915276,
            1890678.0106959,
          ]),
        },
      },
      meta: { base: { symbol: "ANTFUN" }, quote: { symbol: "USDT" } },
    });
    const minuteOld = jsonBytes(makeGeckoBody(500, 60));
    const minuteNew = jsonBytes(makeGeckoBody(DEFAULT_MINUTE_OHLCV_LIMIT, 60));
    const hourOld = jsonBytes(makeGeckoBody(60, 3600));
    const hourNew = jsonBytes(makeGeckoBody(DEFAULT_HOURLY_OHLCV_LIMIT, 3600));
    const minuteSaved = minuteOld - minuteNew;
    const hourSaved = hourOld - hourNew;
    console.info("BR25b Gecko OHLCV fixture wire bytes", {
      minuteOld,
      minuteNew,
      minuteSaved,
      minutePctSaved: Number(((minuteSaved / minuteOld) * 100).toFixed(1)),
      hourOld,
      hourNew,
      hourSaved,
      hourPctSaved: Number(((hourSaved / hourOld) * 100).toFixed(1)),
    });
    expect(minuteNew).toBeLessThan(minuteOld);
    expect(hourNew).toBeLessThan(hourOld);
    expect(minuteSaved).toBeGreaterThan(30_000);
    expect(hourSaved).toBeGreaterThan(2_000);
  });
});
