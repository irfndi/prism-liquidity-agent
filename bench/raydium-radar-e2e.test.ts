import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { program } from "../engine/program.js";
import { parseRaydiumPool, toRaydiumPoolSnapshot } from "../engine/raydium-market-service.js";
import { DbLive } from "../engine/db-service.js";
import {
  AuditService,
  DbService,
  type AdapterApi,
  type DbApi,
  type RaydiumMarketApi,
} from "../engine/services.js";
import type { RaydiumPoolSnapshot } from "../engine/types.js";
import { RBLX_SOL_CLMM_POOL, SOL_USDC_AMM_V4_POOL } from "./fixtures/raydium.js";
import { asOwner, makeAdapter, makePool, makeTestLayer, runProgramCycle } from "./helpers.js";

const METEORA_POOL = "MeteoraScanPool1111111111111111111111111111111";
const RBLX_POOL = RBLX_SOL_CLMM_POOL.id;
const SOL_USDC_POOL = SOL_USDC_AMM_V4_POOL.id;
const FIXED_OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");

describe("read-only Raydium radar persistence (isolated table)", () => {
  it("persists latest snapshots per pool, round-trips all fields, and prunes old rows with pool snapshots", async () => {
    const programEffect = Effect.gen(function* () {
      const db = yield* DbService;
      const observation = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!;
      const snapshot = {
        poolAddress: observation.poolAddress,
        timestamp: FIXED_OBSERVED_AT,
        protocol: observation.protocol,
        venue: observation.venue,
        programId: observation.programId,
        poolType: observation.poolType,
        pairName: observation.pairName,
        tokenA: {
          mint: observation.tokenA.mint,
          symbol: observation.tokenA.symbol,
          decimals: observation.tokenA.decimals,
        },
        tokenB: {
          mint: observation.tokenB.mint,
          symbol: observation.tokenB.symbol,
          decimals: observation.tokenB.decimals,
        },
        tvlUsd: observation.tvlUsd,
        volume24hUsd: observation.volume24hUsd,
        fees24hUsd: observation.fees24hUsd,
        feeAprPct: observation.feeAprPct,
        aprPct: observation.aprPct,
        rewardAprPct: observation.rewardAprPct,
        feeRate: observation.feeRate,
        tradeFeeRate: observation.tradeFeeRate,
        protocolFeeRate: observation.protocolFeeRate,
        fundFeeRate: observation.fundFeeRate,
        tickSpacing: observation.tickSpacing,
        hasDynamicFee: observation.hasDynamicFee,
        feeOn: observation.feeOn,
        marketId: observation.marketId,
        configId: observation.configId,
        priceNative: observation.priceNative,
        tokenAPriceUsd: 69.91,
        tokenBPriceUsd: 55.36,
        poolCreatedAtMs: 1_788_982_442_000,
        poolAgeHours: 96,
        poolAgeSource: "dexscreener-pair-created-at",
        statsSource: observation.statsSource,
      } satisfies RaydiumPoolSnapshot;
      yield* db.saveRaydiumSnapshot(snapshot);
      yield* db.saveRaydiumSnapshot({
        ...snapshot,
        timestamp: FIXED_OBSERVED_AT + 1_000,
        tvlUsd: 21_000,
      });
      const second = parseRaydiumPool(SOL_USDC_AMM_V4_POOL, FIXED_OBSERVED_AT + 2_000)!;
      yield* db.saveRaydiumSnapshot({
        ...snapshot,
        poolAddress: second.poolAddress,
        timestamp: FIXED_OBSERVED_AT + 2_000,
        venue: second.venue,
        pairName: second.pairName,
        tokenA: {
          mint: second.tokenA.mint,
          symbol: second.tokenA.symbol,
          decimals: second.tokenA.decimals,
        },
        tokenB: {
          mint: second.tokenB.mint,
          symbol: second.tokenB.symbol,
          decimals: second.tokenB.decimals,
        },
        tvlUsd: second.tvlUsd,
        tickSpacing: null,
        hasDynamicFee: false,
      });
      const latest = yield* db.getLatestRaydiumSnapshots(10);
      const oldCutoff = FIXED_OBSERVED_AT + 500;
      const pruned = yield* db.pruneSnapshots(oldCutoff);
      const remaining = yield* db.getLatestRaydiumSnapshots(10);
      return { latest, pruned, remaining };
    });
    const result = await Effect.runPromise(programEffect.pipe(Effect.provide(DbLive(":memory:"))));

    expect(result.latest).toHaveLength(2);
    expect(result.latest[0]!.poolAddress).toBe(SOL_USDC_POOL);
    expect(result.latest[1]).toMatchObject({
      poolAddress: RBLX_POOL,
      timestamp: FIXED_OBSERVED_AT + 1_000,
      protocol: "raydium",
      venue: "raydium-clmm",
      pairName: "RBLX/WSOL",
      tokenA: { mint: RBLX_SOL_CLMM_POOL.mintA.address, symbol: "RBLX", decimals: 6 },
      tokenB: { mint: RBLX_SOL_CLMM_POOL.mintB.address, symbol: "WSOL", decimals: 9 },
      tvlUsd: 21_000,
      feeAprPct: 881.89,
      feeRate: 0.0015,
      tradeFeeRate: 1500,
      tickSpacing: 10,
      hasDynamicFee: true,
      feeOn: "TokenB",
      configId: "J8u7HvA1g1p2CdhBFdsnTxDzGkekRpdw4GrL9MKU2D3U",
      tokenAPriceUsd: 69.91,
      tokenBPriceUsd: 55.36,
      poolAgeHours: 96,
      poolAgeSource: "dexscreener-pair-created-at",
      statsSource: "raydium-api-v3",
    });
    // Only the first RBLX row at FIXED_OBSERVED_AT is older than +500; the
    // RBLX +1000 row and SOL/USDC +2000 row remain.
    expect(result.pruned).toBe(1);
    expect(result.remaining).toHaveLength(2);
    expect(result.remaining.every((row) => row.timestamp > FIXED_OBSERVED_AT + 500)).toBe(true);
  });
});

describe("engine Raydium radar (observability only — never into Meteora execution)", () => {
  function makeLayerWithRaydium(
    raydium: RaydiumMarketApi,
    adapterCalls: string[],
    wrapDb?: (base: DbApi) => Partial<DbApi>,
  ) {
    const baseAdapter = makeAdapter({
      [METEORA_POOL]: makePool({
        address: METEORA_POOL,
        tvlUsd: 100_000,
        volume24hUsd: 500_000,
        fees24hUsd: 2_000,
      }),
    });
    const adapter: AdapterApi = {
      ...baseAdapter,
      getPoolState: (poolAddress, opts) => {
        adapterCalls.push(poolAddress);
        return baseAdapter.getPoolState(poolAddress, opts);
      },
    };
    const layerOptions: Parameters<typeof makeTestLayer>[0] = {
      adapter,
      raydium,
      configOverrides: {
        watchlistPools: [METEORA_POOL],
        raydiumRadarEnabled: true,
        raydiumRadarTopK: 2,
        raydiumRadarRefreshIntervalMs: 10_000,
      },
    };
    if (wrapDb !== undefined) layerOptions.wrapDb = wrapDb;
    return makeTestLayer(layerOptions);
  }

  it("writes normalized Raydium snapshots and never feeds the Raydium pool into scan/audit/positions/execution", async () => {
    const observation = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!;
    const topRequests: Array<{ readonly limit: number; readonly poolType: string | undefined }> =
      [];
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: (limit, poolType) =>
        Effect.sync(() => {
          topRequests.push({ limit, poolType });
          return [observation];
        }),
    };
    const adapterCalls: string[] = [];
    const layer = makeLayerWithRaydium(raydium, adapterCalls);
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly snapshots: ReadonlyArray<RaydiumPoolSnapshot>;
            readonly meteoraSnapshots: ReadonlyArray<unknown>;
            readonly raydiumAudit: ReadonlyArray<{ poolAddress: string }>;
            readonly positions: ReadonlyArray<{ poolAddress: string }>;
          },
          Error,
          never
        >
      >(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const audit = yield* AuditService;
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return {
              snapshots: yield* db.getLatestRaydiumSnapshots(10),
              meteoraSnapshots: yield* db.getSnapshots(RBLX_POOL, 0, Number.MAX_SAFE_INTEGER),
              raydiumAudit: (yield* audit.getRecentDecisions(200)).filter(
                (decision) => decision.poolAddress === RBLX_POOL,
              ),
              positions: (yield* db.getAllPositions()).filter(
                (position) => position.poolAddress === RBLX_POOL,
              ),
            };
          }),
          layer,
        ),
      ),
    );

    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]).toMatchObject({
      poolAddress: RBLX_POOL,
      venue: "raydium-clmm",
      pairName: "RBLX/WSOL",
      tvlUsd: 20831.87,
      volume24hUsd: 213202.05033261311,
      fees24hUsd: 503.3241920564201,
      feeAprPct: 881.89,
      tickSpacing: 10,
      tokenA: { symbol: "RBLX", decimals: 6 },
      tokenB: { symbol: "WSOL", decimals: 9 },
    });
    expect(topRequests).toEqual([{ limit: 2, poolType: "all" }]);
    // The Raydium pool never reaches the Meteora snapshot table, adapter,
    // audit ledger, or position book.
    expect(result.meteoraSnapshots).toHaveLength(0);
    expect(result.raydiumAudit).toHaveLength(0);
    expect(result.positions).toHaveLength(0);
    expect(adapterCalls).toContain(METEORA_POOL);
    expect(adapterCalls).not.toContain(RBLX_POOL);
  });

  it("runs due snapshot retention on the empty-scan path when radar is enabled", async () => {
    const observation = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!;
    const oldObservation = parseRaydiumPool(
      RBLX_SOL_CLMM_POOL,
      FIXED_OBSERVED_AT - 30 * 86_400_000,
    )!;
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () => Effect.succeed([observation]),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      raydium,
      configOverrides: {
        watchlistPools: [],
        raydiumRadarEnabled: true,
        raydiumRadarTopK: 2,
        raydiumRadarRefreshIntervalMs: 10_000,
      },
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPoolSnapshot>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.saveRaydiumSnapshot(toRaydiumPoolSnapshot(oldObservation));
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return yield* db.getLatestRaydiumSnapshots(10);
          }),
          layer,
        ),
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.timestamp).toBe(FIXED_OBSERVED_AT);
  });

  it("continues the Meteora scan when a radar snapshot write fails", async () => {
    const observation = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!;
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () => Effect.succeed([observation]),
    };
    const adapterCalls: string[] = [];
    const layer = makeLayerWithRaydium(raydium, adapterCalls, () => ({
      saveRaydiumSnapshot: () => Effect.fail(new Error("disk full")),
    }));
    const snapshots = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPoolSnapshot>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return yield* db.getLatestRaydiumSnapshots(10);
          }),
          layer,
        ),
      ),
    );
    expect(snapshots).toEqual([]);
    expect(adapterCalls).toContain(METEORA_POOL);
  });

  it("returns typed Effect failures when the Raydium snapshot table is missing", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-raydium-db-error-"));
    const dbPath = path.join(dir, "test.db");
    try {
      const outcome = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const raw = new Database(dbPath);
            raw.run("DROP TABLE raydium_pool_snapshots");
            raw.close();
            const snapshot = toRaydiumPoolSnapshot(
              parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!,
            );
            const saved = yield* db.saveRaydiumSnapshot(snapshot).pipe(Effect.result);
            const loaded = yield* db.getLatestRaydiumSnapshots(10).pipe(Effect.result);
            const pruned = yield* db.pruneSnapshots(FIXED_OBSERVED_AT).pipe(Effect.result);
            return { saved: saved._tag, loaded: loaded._tag, pruned: pruned._tag };
          }),
          DbLive(dbPath),
        ),
      );
      expect(outcome).toEqual({ saved: "Failure", loaded: "Failure", pruned: "Failure" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is a no-op when RAYDIUM_RADAR_ENABLED is false (default)", async () => {
    let calls = 0;
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.sync(() => {
          calls += 1;
          return [parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!];
        }),
    };
    const adapter = makeAdapter({ [METEORA_POOL]: makePool({ address: METEORA_POOL }) });
    const layer = makeTestLayer({
      adapter,
      raydium,
      configOverrides: { watchlistPools: [METEORA_POOL] },
    });
    const snapshots = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPoolSnapshot>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return yield* db.getLatestRaydiumSnapshots(10);
          }),
          layer,
        ),
      ),
    );
    expect(calls).toBe(0);
    expect(snapshots).toEqual([]);
  });

  it("fails open when the provider returns nothing (scan cycle still completes)", async () => {
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () => Effect.succeed([]),
    };
    const adapterCalls: string[] = [];
    const layer = makeLayerWithRaydium(raydium, adapterCalls);
    const snapshots = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPoolSnapshot>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return yield* db.getLatestRaydiumSnapshots(10);
          }),
          layer,
        ),
      ),
    );
    expect(snapshots).toEqual([]);
    expect(adapterCalls).toContain(METEORA_POOL);
  });
});
