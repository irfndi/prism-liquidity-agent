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

  it("measures exact deferred GoPlus prefetch response bytes and launch detail reuse bytes", () => {
    // ~2.5 KB/mint matches the observed GoPlus average (mostly the unused
    // holders/lp_holders arrays).
    const holders = Array.from({ length: 7 }, (_, i) => ({
      address: `Holder${i.toString().padStart(2, "0")}1111111111111111111111111111111`,
      tag: "",
      is_contract: 0,
      balance: "1234567890123456789",
      percent: "0.012345",
      is_locked: 0,
    }));
    const result: Record<string, JsonValue> = {};
    for (let i = 0; i < 100; i += 1) {
      result[`MintFixture${i.toString().padStart(3, "0")}111111111111111111111111`] = {
        creator_address: "Creator1111111111111111111111111111111111",
        owner_address: "Owner111111111111111111111111111111111111",
        mintable: { status: "0" },
        freezable: { status: "1" },
        closable: { status: "0" },
        none_transferable: "0",
        balance_mutable_authority: { status: "0" },
        transfer_hook: [],
        trusted_token: 0,
        holder_count: "12345",
        total_supply: "1000000000000000000",
        holders,
        lp_holders: holders,
      };
    }
    const bytesPerGoPlusChunk = jsonBytes({ code: 1, message: "OK", result });
    const detailFixture = {
      address: "PoolDetailFixture1111111111111111111111111111",
      name: "SOL-LAUNCH",
      token_x: {
        address: SOL_MINT,
        symbol: "SOL",
        decimals: 9,
        price: 150.25,
        freeze_authority_disabled: true,
        is_verified: true,
        holders: 123456,
        total_supply: 1_000_000_000,
        market_cap: 150_000_000,
      },
      token_y: {
        address: LAUNCH_MINT,
        symbol: "LAUNCH",
        decimals: 6,
        price: 0.042,
        freeze_authority_disabled: true,
        is_verified: true,
        holders: 4321,
        total_supply: 1_000_000_000,
        market_cap: 42_000_000,
      },
      pool_config: { bin_step: 100, base_fee_pct: 2, max_fee_pct: 0, protocol_fee_pct: 5 },
      dynamic_fee_pct: 0.2,
      tvl: 300_000,
      current_price: 0.042,
      apr: 60,
      apy: 82,
      has_farm: false,
      farm_apr: 0,
      farm_apy: 0,
      volume: {
        "30m": 50_000,
        "1h": 100_000,
        "2h": 200_000,
        "4h": 400_000,
        "12h": 800_000,
        "24h": 900_000,
      },
      fees: { "30m": 2_000, "1h": 4_000, "2h": 8_000, "4h": 16_000, "12h": 32_000, "24h": 2_400 },
      fee_tvl_ratio: {
        "30m": 0.006,
        "1h": 0.013,
        "2h": 0.026,
        "4h": 0.053,
        "12h": 0.1,
        "24h": 0.016,
      },
      is_blacklisted: false,
      launchpad: "",
      tags: [],
    };
    const detailBytes = jsonBytes(detailFixture);
    const launchPoolsPerCycle = 30;
    const detailBytesSavedPerCycle = detailBytes * launchPoolsPerCycle;
    console.info("BR24/BR22/BR25b wire byte savings (fixture-measured)", {
      goPlusBytesPer100MintChunk: bytesPerGoPlusChunk,
      goPlusBytesSkippedPer200MintPrefetch: bytesPerGoPlusChunk * 2,
      launchDetailBytes: detailBytes,
      launchPoolsPerCycle,
      launchDetailBytesSavedPerCycle: detailBytesSavedPerCycle,
    });
    expect(bytesPerGoPlusChunk).toBeGreaterThan(100_000);
    expect(detailBytesSavedPerCycle).toBeGreaterThan(30_000);
  });
});
