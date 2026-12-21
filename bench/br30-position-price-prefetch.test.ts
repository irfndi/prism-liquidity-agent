import { describe, expect, it, vi, afterEach } from "vitest";
import { Effect, Layer } from "effect";
import { AdapterService, DbService } from "../engine/services.js";
import { makeAdapterLive } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { resetJupiterGateForTest } from "../engine/jupiter-client.js";
import { program } from "../engine/program.js";
import {
  installWireMeter,
  settleWireMeterResponses,
  setWireMeterEnabled,
  snapshotAndResetWireBytes,
} from "../engine/wire-meter.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

function mintAddress(prefix: string, index: number): string {
  const suffix = "11111111111111111111111111111111111111111";
  return `${prefix}${String(index).padStart(4, "0")}${suffix}`.slice(0, 44);
}

function makePriceAdapterLayer(): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      solanaRpcUrl: "https://rpc.example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      paperTrading: false,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: makeAdapterLive returns an AdapterService layer with no remaining requirements.
  return Layer.provide(
    makeAdapterLive(async () => {
      throw new Error("DLMM client unused in price-batch test");
    }),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function parseIds(url: string): string[] {
  return (new URL(url).searchParams.get("ids") ?? "").split(",").filter((id) => id.length > 0);
}

function priceBody(mints: ReadonlyArray<string>): string {
  const body: Record<string, { usdPrice: number }> = {};
  mints.forEach((mint, index) => {
    body[mint] = { usdPrice: 1 + index / 100 };
  });
  return JSON.stringify(body);
}

describe("BR30 batched position-price prefetch", () => {
  let uninstallMeter: (() => void) | null = null;

  afterEach(() => {
    uninstallMeter?.();
    uninstallMeter = null;
    vi.unstubAllGlobals();
    resetJupiterGateForTest();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
  });

  it("measures one batched Price v3 prefetch vs per-position 2-mint reads", async () => {
    const pairs = Array.from(
      { length: 10 },
      (_, index) =>
        [mintAddress("MintXA", index * 2), mintAddress("MintYA", index * 2 + 1)] as const,
    );
    const allMints = pairs.flatMap((pair) => [...pair]);
    const requested: Array<ReadonlyArray<string>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        const ids = parseIds(url);
        requested.push(ids);
        return new Response(priceBody(ids), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    uninstallMeter = installWireMeter();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();

    const runLayerEffect = <A, E>(effect: Effect.Effect<A, E, AdapterService>) =>
      Effect.runPromise(Effect.provide(effect, makePriceAdapterLayer()));

    // Baseline: each position mark asks for its own 2-mint price pair.
    const before = await runLayerEffect(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        for (const [x, y] of pairs) {
          yield* adapter.getTokenPrices([x, y], { useFallback: false });
        }
        yield* Effect.promise(() => settleWireMeterResponses());
        return snapshotAndResetWireBytes();
      }),
    );

    // After: one prefetch for every tracked position's leg mints, then the
    // same per-position reads served from the price cache (zero HTTP).
    requested.length = 0;
    const after = await runLayerEffect(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.getTokenPrices(allMints, { useFallback: false });
        for (const [x, y] of pairs) {
          yield* adapter.getTokenPrices([x, y], { useFallback: false });
        }
        yield* Effect.promise(() => settleWireMeterResponses());
        return snapshotAndResetWireBytes();
      }),
    );

    const beforeJupiter = before.byHost["api.jup.ag"];
    const afterJupiter = after.byHost["api.jup.ag"];
    expect(beforeJupiter?.calls).toBe(10);
    expect(afterJupiter?.calls).toBe(1);
    expect(beforeJupiter).toBeDefined();
    expect(afterJupiter).toBeDefined();
    if (beforeJupiter === undefined || afterJupiter === undefined) return;
    const beforeWire = beforeJupiter.requestWireBytes + beforeJupiter.responseWireBytes;
    const afterWire = afterJupiter.requestWireBytes + afterJupiter.responseWireBytes;
    expect(afterWire).toBeLessThan(beforeWire);
    expect(beforeJupiter.calls).toBeGreaterThan(afterJupiter.calls);
    console.info("BR30 position-price batch wire bytes (10 positions / 20 mints)", {
      beforeRequests: beforeJupiter.calls,
      beforeWire,
      afterRequests: afterJupiter.calls,
      afterWire,
      reductionPct: ((1 - afterWire / beforeWire) * 100).toFixed(1),
    });
  });

  it("prefetches the union of tracked live position mints once before pool evaluation", async () => {
    const POOL = "Br30PricePrefetchPool111111111111111111111";
    const X1 = mintAddress("Br30MintX", 1);
    const Y1 = mintAddress("Br30MintY", 1);
    const X2 = mintAddress("Br30MintX", 2);
    const Y2 = mintAddress("Br30MintY", 2);
    const priceCalls: Array<ReadonlyArray<string>> = [];
    const events: string[] = [];
    const adapter = makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tokenX: X1,
          tokenY: Y1,
          tokenXSymbol: "X1",
          tokenYSymbol: "Y1",
        }),
      },
      {
        hasWallet: () => true,
        getWalletAddress: () => "Br30Wallet1111111111111111111111111111111111",
        getWalletBalanceUsd: () => Effect.succeed(10_000),
        getWalletHoldings: () => Effect.succeed(new Map()),
        getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
        getPositions: () => Effect.succeed([{ id: "pos-br30-a" }, { id: "pos-br30-b" }]),
        getAllWalletPositions: () =>
          Effect.succeed([
            {
              poolAddress: POOL,
              positionPubKey: "pos-br30-a",
              lowerBinId: 4980,
              upperBinId: 5020,
            },
            {
              poolAddress: POOL,
              positionPubKey: "pos-br30-b",
              lowerBinId: 4980,
              upperBinId: 5020,
            },
          ]),
        getTokenPrices: (mints: ReadonlyArray<string>) => {
          priceCalls.push([...mints]);
          events.push(`prices:${mints.join(",")}`);
          return Effect.succeed(Object.fromEntries(mints.map((mint) => [mint, 1])));
        },
        getPositionValueUsd: (_poolAddress: string, positionPubKey: string) => {
          events.push(`mark:${positionPubKey}`);
          return Effect.succeed(100);
        },
      },
    );
    const layer = makeTestLayer({
      adapter,
      datapi: {
        getPoolData: (address: string) =>
          Effect.succeed(
            address === POOL
              ? makeDatapiStats({
                  address: POOL,
                  tvlUsd: 100_000,
                  volume24hUsd: 40_000,
                  fees24hUsd: 400,
                  currentPrice: 150,
                  tokenXMint: X1,
                  tokenYMint: Y1,
                })
              : null,
          ),
      },
      configOverrides: {
        paperTrading: false,
        watchlistPools: [POOL],
        autonomousTokenMode: "off",
        autoUpdate: false,
        scanIntervalMs: 3_600_000,
        minPoolTvlUsd: 1_000,
        maxOpenPositions: 4,
        maxPositionsPerPool: 2,
        minYieldExitAgeMs: 86_400_000,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition({
        ...makePosition({
          poolAddress: POOL,
          positionId: "pos-br30-a",
          positionPubKey: "pos-br30-a",
          tokenXSymbol: "X1",
          tokenYSymbol: "Y1",
          depositedUsd: 100,
          currentValueUsd: 100,
          timestamp: Date.now() - 60_000,
        }),
        tokenXMint: X1,
        tokenYMint: Y1,
      });
      yield* db.savePosition({
        ...makePosition({
          poolAddress: POOL,
          positionId: "pos-br30-b",
          positionPubKey: "pos-br30-b",
          tokenXSymbol: "X2",
          tokenYSymbol: "Y2",
          depositedUsd: 100,
          currentValueUsd: 100,
          timestamp: Date.now() - 60_000,
        }),
        tokenXMint: X2,
        tokenYMint: Y2,
      });
      yield* runProgramCycle(program, { fallbackMs: 3_000 });
    });
    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(Effect.provide(test, layer)),
    );

    const unionCall = priceCalls.find(
      (call) => call.includes(X1) && call.includes(Y1) && call.includes(X2) && call.includes(Y2),
    );
    expect(unionCall).toBeDefined();
    expect(unionCall).toEqual(expect.arrayContaining([X1, Y1, X2, Y2]));
    expect(priceCalls.filter((call) => call.includes(X1) || call.includes(X2))).toHaveLength(1);
    expect(events.filter((event) => event.startsWith("mark:")).length).toBeGreaterThanOrEqual(1);
    const prefetchIndex = events.findIndex(
      (event) => event.startsWith("prices:") && event.includes(X1),
    );
    const firstMarkIndex = events.findIndex((event) => event.startsWith("mark:"));
    expect(prefetchIndex).toBeGreaterThanOrEqual(0);
    expect(firstMarkIndex).toBeGreaterThan(prefetchIndex);
    // SOL budget reads may still ask for SOL alone; the prefetch must not.
    expect(unionCall).not.toContain(SOL_MINT);
  });

  it("skips the prefetch in paper trading and when no live position has mints", async () => {
    const POOL = "Br30PriceSkipPaperPool111111111111111111111";
    const priceCalls: Array<ReadonlyArray<string>> = [];
    const adapter = makeAdapter(
      { [POOL]: makePool({ address: POOL, tokenX: "MintXSkip", tokenY: "MintYSkip" }) },
      {
        hasWallet: () => true,
        getWalletAddress: () => "Br30WalletSkip1111111111111111111111111111111",
        getTokenPrices: (mints: ReadonlyArray<string>) => {
          priceCalls.push([...mints]);
          return Effect.succeed({});
        },
        getPositionValueUsd: () => Effect.succeed(100),
      },
    );
    const layer = makeTestLayer({
      adapter,
      datapi: {
        getPoolData: () =>
          Effect.succeed(makeDatapiStats({ address: POOL, tvlUsd: 100_000, feeTvlRatio24h: 0.01 })),
      },
      configOverrides: {
        paperTrading: true,
        watchlistPools: [POOL],
        autoUpdate: false,
        scanIntervalMs: 3_600_000,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition({
        ...makePosition({
          poolAddress: POOL,
          positionId: "pos-br30-paper",
          depositedUsd: 100,
          currentValueUsd: 100,
          timestamp: Date.now() - 60_000,
        }),
        tokenXMint: "MintXPaper",
        tokenYMint: "MintYPaper",
      });
      yield* runProgramCycle(program, { fallbackMs: 2_000 });
    });
    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(Effect.provide(test, layer)),
    );
    expect(priceCalls.some((call) => call.includes("MintXPaper"))).toBe(false);
  });
});
