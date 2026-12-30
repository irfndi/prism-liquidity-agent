import { describe, expect, it, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  AdapterService,
  type AdapterApi,
  type MeteoraDatapiApi,
  type MeteoraPoolStats,
} from "../engine/services.js";
import {
  makeAdapterLive,
  type DlmmCreate,
  type DlmmCreateMultiple,
  type MeteoraDlmmClient,
} from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { CircuitBreakerOpenError } from "../engine/adapter-retry.js";
import { takeRpcDegradation } from "../engine/cycle-health.js";
import { program } from "../engine/program.js";
import {
  clearGeckoCacheForTest,
  getGeckoPoolStats,
  setGeckoRequestIntervalMsForTest,
  type FetchLike as GeckoFetchLike,
} from "../engine/gecko-terminal-service.js";
import { getGeckoPoolOhlcv, resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { waitForGeckoRequestSlot } from "../engine/gecko-pacer.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  mockFetch,
  runProgramCycle,
} from "./helpers.js";

function fakeDlmmClient(pool: PublicKey, decimalsX = 6, decimalsY = 9): MeteoraDlmmClient {
  const unused = async (): Promise<never> => {
    throw new Error("unused in DLMM prefetch test");
  };
  return {
    pubkey: pool,
    lbPair: {
      activeId: 5000,
      binStep: 100,
      tokenXMint: PublicKey.default,
      tokenYMint: PublicKey.default,
      reserveX: PublicKey.default,
      reserveY: PublicKey.default,
      rewardInfos: [],
    },
    getFeeInfo: () => ({ baseFeeRatePercentage: { toNumber: () => 0.25 } }),
    tokenX: { publicKey: PublicKey.default, mint: { decimals: decimalsX } },
    tokenY: { publicKey: PublicKey.default, mint: { decimals: decimalsY } },
    getActiveBin: unused,
    getBinsAroundActiveBin: unused,
    getPosition: unused,
    getPositionsByUserAndLbPair: unused,
    refetchStates: unused,
    simulateRebalancePosition: unused,
    rebalancePosition: unused,
    initializePositionAndAddLiquidityByStrategy: unused,
    removeLiquidity: unused,
    closePositionIfEmpty: unused,
    claimSwapFee: unused,
    claimAllLMRewards: unused,
  };
}

function buildAdapterPrefetchLayer(
  createDlmm: DlmmCreate,
  createMultiple: DlmmCreateMultiple,
  configOverrides: Parameters<typeof defaultAppConfig>[0] = {},
): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      solanaRpcUrl: "https://example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      updateCheckIntervalMs: 216_000_000,
      ...configOverrides,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return Layer.provide(
    makeAdapterLive(createDlmm, createMultiple),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function geckoStatsResponse() {
  return {
    data: {
      id: "solana_PacerPool",
      type: "pool",
      attributes: {
        volume_usd: { h24: "1000000" },
        reserve_in_usd: "500000",
        pool_fee_percentage: null,
        base_token_price_usd: "2",
        quote_token_price_usd: "1",
      },
    },
  };
}

function geckoOhlcvResponse() {
  return {
    data: {
      attributes: {
        ohlcv_list: [[1_800_000_000, 1, 2, 0.5, 1.5, 100]],
      },
    },
    meta: {
      base: { address: "BaseMint" },
      quote: { address: "QuoteMint" },
    },
  };
}

describe("BR28 shared GeckoTerminal pacer", () => {
  afterEach(() => {
    setGeckoRequestIntervalMsForTest(2_100);
    clearGeckoCacheForTest();
    resetGeckoOhlcvCache();
    vi.restoreAllMocks();
  });

  it("paces pool-stats and OHLCV requests against one shared 30 req/min slot queue", async () => {
    clearGeckoCacheForTest();
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(80);
    const fetchTimes: number[] = [];
    const fetchImpl: GeckoFetchLike = (input) => {
      fetchTimes.push(Date.now());
      const href = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      const body = href.includes("/ohlcv/") ? geckoOhlcvResponse() : geckoStatsResponse();
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    };
    const stats = await getGeckoPoolStats("PacerStatsPool", {
      baseFeeRate: 0.003,
      fetchImpl,
    });
    const ohlcv = await getGeckoPoolOhlcv("PacerOhlcvPool", {
      fetchImpl,
      baseUrl: "https://gecko-pacer.example/api/v2",
    });
    expect(stats).not.toBeNull();
    expect(ohlcv).not.toBeNull();
    expect(fetchTimes).toHaveLength(2);
    expect(fetchTimes[1]! - fetchTimes[0]!).toBeGreaterThanOrEqual(70);
  });

  it("spaces dispatch starts from the previous actual start after an event-loop stall", async () => {
    setGeckoRequestIntervalMsForTest(30);
    const starts: number[] = [];
    const workers = Array.from({ length: 3 }, () =>
      waitForGeckoRequestSlot().then(() => {
        starts.push(Date.now());
      }),
    );
    const stallUntil = Date.now() + 100;
    while (Date.now() < stallUntil) {
      // Simulate a synchronous event-loop stall while timers are pending.
    }
    await Promise.all(workers);
    expect(starts).toHaveLength(3);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(20);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(20);
  });
});

describe("BR28 DLMM.createMultiple prefetch", () => {
  it("prefetches at most the client-cache bound and falls back on demand beyond it", async () => {
    const addresses = Array.from({ length: 129 }, () => Keypair.generate().publicKey.toBase58());
    const batchChunks: Array<ReadonlyArray<string>> = [];
    const singleCreates: string[] = [];
    const createDlmm: DlmmCreate = async (_connection, publicKey) => {
      singleCreates.push(publicKey.toBase58());
      return fakeDlmmClient(publicKey);
    };
    const createMultiple: DlmmCreateMultiple = async (_connection, pubkeys) => {
      batchChunks.push(pubkeys.map((key) => key.toBase58()));
      return pubkeys.map((key) => fakeDlmmClient(key));
    };
    const scales = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.prefetchDlmms!(addresses);
        return yield* Effect.all([
          adapter.getPriceScale!(addresses[0]!),
          adapter.getPriceScale!(addresses[128]!),
        ]);
      }).pipe(Effect.provide(buildAdapterPrefetchLayer(createDlmm, createMultiple))),
    );
    // The LRU holds 128 clients; prefetching more would evict the ones it just
    // warmed before the scan consumes them (an eviction cascade).
    expect(batchChunks.map((chunk) => chunk.length)).toEqual([128]);
    expect(batchChunks[0]![0]).toBe(addresses[0]);
    // Pool 129 was not prefetched, so the scan creates it on demand.
    expect(singleCreates).toEqual([addresses[128]]);
    expect(scales[0]).toBeCloseTo(0.001);
    expect(scales[1]).toBeCloseTo(0.001);
  });

  it("keeps web3.js's in-place 429 retry on the retained DLMM client connection", async () => {
    takeRpcDegradation();
    const pool = Keypair.generate().publicKey.toBase58();
    let retained: Connection | undefined;
    const createDlmm: DlmmCreate = async (connection, publicKey) => {
      retained = connection;
      return fakeDlmmClient(publicKey);
    };
    const createMultiple: DlmmCreateMultiple = async (_connection, pubkeys) =>
      pubkeys.map((key) => fakeDlmmClient(key));
    let primaryRequests = 0;
    const restore = mockFetch(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("primary.example")) {
        primaryRequests += 1;
        if (primaryRequests === 1) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "1",
              error: { code: 429, message: "Too many requests" },
            }),
            { status: 429, statusText: "Too Many Requests" },
          );
        }
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: "1", result: { context: { slot: 1 }, value: null } }),
        { status: 200 },
      );
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getPriceScale!(pool);
        }).pipe(
          Effect.provide(
            buildAdapterPrefetchLayer(createDlmm, createMultiple, {
              solanaRpcUrl: "https://primary.example/rpc",
              solanaRpcFallbackUrl: "https://fallback.example/rpc",
              rpcMinIntervalMs: 0,
            }),
          ),
        ),
      );
      expect(retained).toBeDefined();
      const info = await retained!.getAccountInfo(Keypair.generate().publicKey);
      expect(info).toBeNull();
      expect(primaryRequests).toBe(2);
    } finally {
      restore();
      takeRpcDegradation();
      vi.restoreAllMocks();
    }
  });

  it("keeps an 80-pool active scan set warm across cycles with the 128-client bound", async () => {
    const addresses = Array.from({ length: 80 }, () => Keypair.generate().publicKey.toBase58());
    const batchChunks: Array<ReadonlyArray<string>> = [];
    let singleCreates = 0;
    const createDlmm: DlmmCreate = async (_connection, publicKey) => {
      singleCreates += 1;
      return fakeDlmmClient(publicKey);
    };
    const createMultiple: DlmmCreateMultiple = async (_connection, pubkeys) => {
      batchChunks.push(pubkeys.map((key) => key.toBase58()));
      return pubkeys.map((key) => fakeDlmmClient(key));
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.prefetchDlmms!(addresses);
        // Next cycle: every pool is still fresh in the LRU, so the prefetch
        // is a no-op. A 32-entry bound thrashed the tail and re-paid RPCs.
        yield* adapter.prefetchDlmms!(addresses);
        yield* adapter.getPriceScale!(addresses[79]!);
      }).pipe(Effect.provide(buildAdapterPrefetchLayer(createDlmm, createMultiple))),
    );
    expect(batchChunks.map((chunk) => chunk.length)).toEqual([80]);
    expect(singleCreates).toBe(0);
  });

  it("falls back cleanly to single DLMM.create when the batch errors", async () => {
    const addresses = Array.from({ length: 2 }, () => Keypair.generate().publicKey.toBase58());
    const singleCreates: string[] = [];
    const createDlmm: DlmmCreate = async (_connection, publicKey) => {
      singleCreates.push(publicKey.toBase58());
      return fakeDlmmClient(publicKey);
    };
    const createMultiple: DlmmCreateMultiple = async () => {
      throw new Error("batch RPC failed");
    };
    const scale = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.prefetchDlmms!(addresses);
        return yield* adapter.getPriceScale!(addresses[0]!);
      }).pipe(Effect.provide(buildAdapterPrefetchLayer(createDlmm, createMultiple))),
    );
    expect(singleCreates).toEqual(addresses);
    expect(scale).toBeCloseTo(0.001);
  });

  it("skips single DLMM.create fallbacks when the batch fails with open RPC circuits", async () => {
    const addresses = Array.from({ length: 2 }, () => Keypair.generate().publicKey.toBase58());
    const singleCreates: string[] = [];
    const createDlmm: DlmmCreate = async (_connection, publicKey) => {
      singleCreates.push(publicKey.toBase58());
      return fakeDlmmClient(publicKey);
    };
    const createMultiple: DlmmCreateMultiple = async () => {
      throw new CircuitBreakerOpenError({ message: "All RPC provider circuits are OPEN" });
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.prefetchDlmms!(addresses);
      }).pipe(Effect.provide(buildAdapterPrefetchLayer(createDlmm, createMultiple))),
    );
    expect(singleCreates).toEqual([]);
  });

  it("serves decimals from immutable metadata after the full-client TTL expires", async () => {
    const pool = Keypair.generate().publicKey.toBase58();
    let singleCreates = 0;
    const createDlmm: DlmmCreate = async (_connection, publicKey) => {
      singleCreates += 1;
      return fakeDlmmClient(publicKey);
    };
    const createMultiple: DlmmCreateMultiple = async (_connection, pubkeys) =>
      pubkeys.map((key) => fakeDlmmClient(key));
    const scales = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.prefetchDlmms!([pool]);
        const first = yield* adapter.getPriceScale!(pool);
        yield* Effect.sleep(30);
        const second = yield* adapter.getPriceScale!(pool);
        return { first, second };
      }).pipe(
        Effect.provide(
          buildAdapterPrefetchLayer(createDlmm, createMultiple, {
            dlmmCacheTtlMs: 5,
          }),
        ),
      ),
    );
    expect(scales.first).toBeCloseTo(0.001);
    expect(scales.second).toBeCloseTo(0.001);
    // The ~0.6 MB client is gone after TTL; ten decimals never change, so the
    // bounded immutable-metadata cache answers without rebuilding it.
    expect(singleCreates).toBe(0);
  });

  it("re-prefetches pools whose seeded client expired from the bounded LRU", async () => {
    const pool = Keypair.generate().publicKey.toBase58();
    let batchCalls = 0;
    const createDlmm: DlmmCreate = async (_connection, publicKey) => fakeDlmmClient(publicKey);
    const createMultiple: DlmmCreateMultiple = async (_connection, pubkeys) => {
      batchCalls += 1;
      return pubkeys.map((key) => fakeDlmmClient(key));
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.prefetchDlmms!([pool]);
        yield* Effect.sleep(30);
        yield* adapter.prefetchDlmms!([pool]);
      }).pipe(
        Effect.provide(
          buildAdapterPrefetchLayer(createDlmm, createMultiple, {
            dlmmCacheTtlMs: 5,
          }),
        ),
      ),
    );
    expect(batchCalls).toBe(2);
  });
});

describe("BR28 cycle-start prefetches", () => {
  it("batch-prefetches detail-needed Meteora pools and cold DLMM clients once per cycle", async () => {
    const pool = Keypair.generate().publicKey.toBase58();
    const prefetchDetailCalls: Array<ReadonlyArray<string>> = [];
    const dlmmPrefetchCalls: Array<ReadonlyArray<string>> = [];
    const prefetchedStats = new Map<string, MeteoraPoolStats>();
    const auditRecords: Array<{
      readonly poolAddress: string;
      readonly action: string;
      readonly reasoning: string;
      readonly metricsJson: string | null;
    }> = [];
    const buildPrefetchedStats = (address: string) =>
      makeDatapiStats({
        address,
        tvlUsd: 300_000,
        volume24hUsd: 900_000,
        fees24hUsd: 2_400,
        apr: 60,
        feeTvlRatio1h: 0.05,
        tokenXPriceUsd: 150,
        tokenYPriceUsd: 1,
      });
    const datapi: MeteoraDatapiApi = {
      // The single-pool read only sees data warmed by the batch prefetch:
      // proves the completed cycle consumes the prefetched shared cache.
      getPoolData: (address: string) => Effect.succeed(prefetchedStats.get(address) ?? null),
      getPoolsData: (addresses: readonly string[]) =>
        Effect.sync(() => {
          prefetchDetailCalls.push([...addresses]);
          const result = new Map<string, MeteoraPoolStats>();
          for (const address of addresses) {
            const stats = buildPrefetchedStats(address);
            prefetchedStats.set(address, stats);
            result.set(address, stats);
          }
          return result;
        }),
    };
    const baseAdapter = makeAdapter({
      [pool]: makePool({
        address: pool,
        tokenX: PublicKey.default.toBase58(),
        tokenY: Keypair.generate().publicKey.toBase58(),
        binStep: 100,
        // Deliberately different from the prefetched datapi stats (300k):
        // the audit artifact must reflect the prefetched values.
        tvlUsd: 50_000,
        volume24hUsd: 10_000,
        fees24hUsd: 100,
      }),
    });
    const adapter: AdapterApi = {
      ...baseAdapter,
      prefetchDlmms: (addresses) =>
        Effect.sync(() => {
          dlmmPrefetchCalls.push([...addresses]);
        }),
    };
    const layer = makeTestLayer({
      adapter,
      datapi,
      wrapDb: (base) => ({
        saveAudit: (record) =>
          base.saveAudit(record).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                auditRecords.push(record);
              }),
            ),
          ),
      }),
      configOverrides: {
        watchlistPools: [pool],
        paperTrading: true,
        taGateEnabled: false,
        jupiterTokenRiskEnabled: false,
        minFeeIlRatio: 999,
      },
    });
    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            yield* runProgramCycle(program, { fallbackMs: 4_000 });
          }),
          layer,
        ),
      ),
    );
    expect(prefetchDetailCalls).toEqual([[pool]]);
    expect(dlmmPrefetchCalls).toEqual([[pool]]);
    const decision = auditRecords.find(
      (record) => record.poolAddress === pool && record.metricsJson !== null,
    );
    expect(decision).toBeDefined();
    // SAFETY: audit metricsJson is serialized from PoolMetrics by the audit service fixture.
    const metrics = JSON.parse(decision!.metricsJson!) as {
      pool?: { tvlUsd?: number; volume24hUsd?: number; statsSource?: string };
    };
    expect(metrics.pool?.tvlUsd).toBe(300_000);
    expect(metrics.pool?.volume24hUsd).toBe(900_000);
    expect(metrics.pool?.statsSource).toBe("datapi");
  }, 15_000);
});
