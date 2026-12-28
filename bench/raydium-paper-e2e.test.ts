import { describe, expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AppConfig } from "../engine/config-service.js";
import { program } from "../engine/program.js";
import {
  DbLive,
  readRaydiumPaperBookReadOnly,
  resetRaydiumPaperBook,
} from "../engine/db-service.js";
import { parseRaydiumPool, type RaydiumPoolObservation } from "../engine/raydium-market-service.js";
import {
  AuditService,
  DbService,
  type AdapterApi,
  type RaydiumMarketApi,
} from "../engine/services.js";
import type { RaydiumPaperPositionRecord } from "../engine/types.js";
import { RBLX_SOL_CLMM_POOL } from "./fixtures/raydium.js";
import { asOwner, makeAdapter, makePool, makeTestLayer, runProgramCycle } from "./helpers.js";

const METEORA_POOL = "MeteoraScanPool2222222222222222222222222222";
const RBLX_POOL = RBLX_SOL_CLMM_POOL.id;
const FIXED_OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");

function paperObservation(
  overrides: {
    readonly price?: number | null;
    readonly poolAddress?: string;
    readonly pairName?: string;
  } = {},
): RaydiumPoolObservation {
  const base = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!;
  return {
    ...base,
    // CLMM openTime is 0 in the raw payload; DexScreener age enrichment
    // supplies a positive age in production.
    poolAgeHours: base.poolAgeHours ?? 96,
    poolAddress: overrides.poolAddress ?? base.poolAddress,
    pairName: overrides.pairName ?? base.pairName,
    priceNative: overrides.price === undefined ? base.priceNative : overrides.price,
  };
}

function makePaperPosition(
  overrides: Partial<RaydiumPaperPositionRecord> = {},
): RaydiumPaperPositionRecord {
  return {
    positionId: "raydium-paper-seeded",
    poolAddress: RBLX_POOL,
    venue: "raydium-clmm",
    pairName: "RBLX/WSOL",
    tokenAMint: RBLX_SOL_CLMM_POOL.mintA.address,
    tokenASymbol: "RBLX",
    tokenADecimals: 6,
    tokenBMint: RBLX_SOL_CLMM_POOL.mintB.address,
    tokenBSymbol: "WSOL",
    tokenBDecimals: 9,
    entryPriceNative: 100,
    entryQuotePriceUsd: null,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 800,
    entryTvlUsd: 20_831.87,
    entryFeeRate: 0.0015,
    entryPoolAgeHours: 96,
    openedAt: FIXED_OBSERVED_AT,
    lastAccruedAt: FIXED_OBSERVED_AT,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    ...overrides,
  };
}

function waitForPaperRows(
  db: {
    readonly getRaydiumPaperPositions: () => Effect.Effect<
      ReadonlyArray<RaydiumPaperPositionRecord>,
      Error
    >;
  },
  done: (rows: ReadonlyArray<RaydiumPaperPositionRecord>) => boolean,
  timeoutMs = 5_000,
): Effect.Effect<ReadonlyArray<RaydiumPaperPositionRecord>, Error> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    let rows = yield* db.getRaydiumPaperPositions();
    while (!done(rows) && Date.now() < deadline) {
      yield* Effect.sleep(25);
      rows = yield* db.getRaydiumPaperPositions();
    }
    return rows;
  });
}

function waitForCondition(check: () => boolean, timeoutMs = 5_000): Effect.Effect<void> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (!check() && Date.now() < deadline) {
      yield* Effect.sleep(25);
    }
  });
}

const PAPER_CONFIG_OVERRIDES = {
  raydiumPaperEnabled: true,
  raydiumPaperPortfolioUsd: 1_000,
  raydiumPaperEntrySizeUsd: 100,
  raydiumPaperMaxOpenPositions: 2,
  raydiumPaperTopK: 5,
  raydiumPaperRefreshIntervalMs: 10_000,
  raydiumPaperMinTvlUsd: 20_000,
  raydiumPaperMinFeeAprPct: 50,
  raydiumPaperMinPoolAgeHours: 24,
  raydiumPaperRangeHalfWidthPct: 0.15,
  raydiumPaperTakeProfitPct: 0.1,
  raydiumPaperStopLossPct: 0.15,
  raydiumPaperMaxHoldHours: 12,
} as const;

describe("Raydium paper ledger DB + read-only report helper", () => {
  it("round-trips open/closed rows and refuses a second open row on the same pool", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-raydium-paper-db-"));
    const dbPath = path.join(dir, "paper.db");
    try {
      const outcome = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const open = makePaperPosition({ entryQuotePriceUsd: 150 });
            const closed = makePaperPosition({
              positionId: "raydium-paper-closed",
              poolAddress: "OtherPool",
              closedAt: FIXED_OBSERVED_AT + 1_000,
              closeReason: "take-profit",
              realizedPnlUsd: 4.5,
            });
            yield* db.saveRaydiumPaperPosition(open);
            yield* db.saveRaydiumPaperPosition(closed);
            const duplicateOpen = yield* Effect.result(
              db.saveRaydiumPaperPosition(makePaperPosition({ positionId: "dup-open" })),
            );
            const rows = yield* db.getRaydiumPaperPositions();
            return { rows, duplicateOpen: duplicateOpen._tag };
          }),
          DbLive(dbPath),
        ),
      );
      expect(outcome.rows).toHaveLength(2);
      expect(outcome.rows.find((row) => row.positionId === "raydium-paper-seeded")).toMatchObject({
        poolAddress: RBLX_POOL,
        venue: "raydium-clmm",
        pairName: "RBLX/WSOL",
        entryPriceNative: 100,
        entryQuotePriceUsd: 150,
        lowerPrice: 85,
        upperPrice: 115,
        depositedUsd: 100,
        entryFeeAprPct: 800,
        closedAt: null,
      });
      expect(outcome.rows.find((row) => row.positionId === "raydium-paper-closed")).toMatchObject({
        closedAt: FIXED_OBSERVED_AT + 1_000,
        closeReason: "take-profit",
        realizedPnlUsd: 4.5,
      });
      expect(outcome.duplicateOpen).toBe("Failure");

      const readOnly = readRaydiumPaperBookReadOnly(dbPath);
      expect(readOnly).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("read-only helper returns [] on a missing DB/table without creating or migrating", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-raydium-paper-readonly-"));
    const dbPath = path.join(dir, "empty.db");
    try {
      const db = new Database(dbPath);
      db.run("CREATE TABLE pool_snapshots (id INTEGER PRIMARY KEY)");
      db.close();
      expect(readRaydiumPaperBookReadOnly(dbPath)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("engine Raydium paper lane E2E (isolated, paper-only)", () => {
  function makePaperLayer(input: {
    readonly raydium: RaydiumMarketApi;
    readonly adapterCalls: string[];
    readonly configOverrides?: Partial<AppConfig>;
  }) {
    const baseAdapter = makeAdapter({
      [METEORA_POOL]: makePool({ address: METEORA_POOL }),
    });
    const adapter: AdapterApi = {
      ...baseAdapter,
      getPoolState: (poolAddress, opts) => {
        input.adapterCalls.push(poolAddress);
        return baseAdapter.getPoolState(poolAddress, opts);
      },
    };
    return makeTestLayer({
      adapter,
      raydium: input.raydium,
      configOverrides: {
        watchlistPools: [METEORA_POOL],
        minPoolTvlUsd: 1_000_000,
        ...PAPER_CONFIG_OVERRIDES,
        ...input.configOverrides,
      },
    });
  }

  it("opens a simulated Raydium position while live adapter, Meteora positions, and audit stay untouched", async () => {
    const observation = paperObservation();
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
    const layer = makePaperLayer({ raydium, adapterCalls });
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly paperRows: ReadonlyArray<RaydiumPaperPositionRecord>;
            readonly meteoraPositions: ReadonlyArray<{ poolAddress: string }>;
            readonly raydiumAudit: ReadonlyArray<{ poolAddress: string }>;
            readonly meteoraSnapshots: ReadonlyArray<{ poolAddress: string }>;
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
              paperRows: yield* waitForPaperRows(db, (rows) => rows.length === 1),
              meteoraPositions: (yield* db.getAllPositions()).filter(
                (position) => position.poolAddress === RBLX_POOL,
              ),
              raydiumAudit: (yield* audit.getRecentDecisions(200)).filter(
                (decision) => decision.poolAddress === RBLX_POOL,
              ),
              meteoraSnapshots: yield* db.getSnapshots(RBLX_POOL, 0, Number.MAX_SAFE_INTEGER),
            };
          }),
          layer,
        ),
      ),
    );
    expect(result.paperRows).toHaveLength(1);
    expect(result.paperRows[0]).toMatchObject({
      poolAddress: RBLX_POOL,
      venue: "raydium-clmm",
      pairName: "RBLX/WSOL",
      depositedUsd: 100,
      currentValueUsd: 100,
      cumulativeFeesUsd: 0,
      closedAt: null,
    });
    expect(result.paperRows[0]!.lowerPrice).toBeLessThan(result.paperRows[0]!.entryPriceNative);
    expect(result.paperRows[0]!.upperPrice).toBeGreaterThan(result.paperRows[0]!.entryPriceNative);
    expect(topRequests).toEqual([{ limit: 5, poolType: "all" }]);
    // The Raydium pool never enters the Meteora adapter/positions/audit/snapshots.
    expect(adapterCalls).toContain(METEORA_POOL);
    expect(adapterCalls).not.toContain(RBLX_POOL);
    expect(result.meteoraPositions).toHaveLength(0);
    expect(result.raydiumAudit).toHaveLength(0);
    expect(result.meteoraSnapshots).toHaveLength(0);
  }, 15_000);

  it("processes exits from a persisted open position on the empty-scan path", async () => {
    const seededPool = "RaydiumPaperExitPool111111111111111111111111";
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.succeed([
          paperObservation({
            poolAddress: seededPool,
            pairName: "EXIT/SOL",
            price: 130,
          }),
        ]),
    };
    const adapterCalls: string[] = [];
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      raydium,
      configOverrides: {
        watchlistPools: [],
        ...PAPER_CONFIG_OVERRIDES,
        raydiumPaperTakeProfitPct: 0.02,
        raydiumPaperRefreshIntervalMs: 10_000,
      },
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const now = Date.now();
            yield* db.saveRaydiumPaperPosition(
              makePaperPosition({
                positionId: "raydium-paper-exit",
                poolAddress: seededPool,
                openedAt: now - 60_000,
                lastAccruedAt: now - 60_000,
              }),
            );
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return yield* waitForPaperRows(db, (rows) => rows[0]?.closeReason === "take-profit");
          }),
          layer,
        ),
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      positionId: "raydium-paper-exit",
      poolAddress: seededPool,
      closeReason: "take-profit",
    });
    expect(rows[0]!.closedAt).not.toBeNull();
    expect(rows[0]!.realizedPnlUsd).toBeGreaterThan(0);
    expect(adapterCalls).toEqual([]);
  }, 15_000);

  it("timebox-closes an overdue position when all observations are missing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () => Effect.succeed([]),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      raydium,
      configOverrides: {
        watchlistPools: [],
        ...PAPER_CONFIG_OVERRIDES,
      },
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const now = Date.now();
            yield* db.saveRaydiumPaperPosition(
              makePaperPosition({
                positionId: "raydium-paper-overdue",
                openedAt: now - 13 * 3_600_000,
                lastAccruedAt: now - 60_000,
              }),
            );
            yield* runProgramCycle(program, { fallbackMs: 5_000, settleMs: 100 });
            return yield* waitForPaperRows(db, (rows) => rows[0]?.closeReason === "timebox");
          }),
          layer,
        ),
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      positionId: "raydium-paper-overdue",
      closeReason: "timebox",
    });
    expect(rows[0]!.closedAt).not.toBeNull();
    expect(Number.isFinite(rows[0]!.realizedPnlUsd)).toBe(true);
  }, 15_000);

  it("does not spend capacity released by a close whose persistence failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = Date.now();
    const secondPool = "RaydiumPaperSecondPool111111111111111111111";
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.succeed([
          paperObservation({ price: 130 }),
          paperObservation({
            poolAddress: secondPool,
            pairName: "SECOND/SOL",
            price: 10,
          }),
        ]),
    };
    const closedSaveAttempts: string[] = [];
    const openedSaveAttempts: string[] = [];
    let seededId = "";
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      raydium,
      configOverrides: {
        watchlistPools: [],
        ...PAPER_CONFIG_OVERRIDES,
        raydiumPaperPortfolioUsd: 100,
        raydiumPaperEntrySizeUsd: 100,
        raydiumPaperMaxOpenPositions: 1,
        raydiumPaperTakeProfitPct: 0.02,
      },
      wrapDb: (base) => ({
        saveRaydiumPaperPositionIfResetGeneration: (position, generation) => {
          if (position.closedAt !== null) closedSaveAttempts.push(position.positionId);
          else if (position.positionId !== seededId) openedSaveAttempts.push(position.positionId);
          if (position.closedAt !== null) return Effect.fail(new Error("close write failed"));
          return base.saveRaydiumPaperPositionIfResetGeneration(position, generation);
        },
      }),
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const seeded = makePaperPosition({
              positionId: "raydium-paper-close-fails",
              openedAt: now - 60_000,
              lastAccruedAt: now - 60_000,
            });
            seededId = seeded.positionId;
            yield* db.saveRaydiumPaperPosition(seeded);
            yield* runProgramCycle(program, { fallbackMs: 5_000, settleMs: 100 });
            yield* waitForCondition(() => closedSaveAttempts.length > 0);
            return yield* db.getRaydiumPaperPositions();
          }),
          layer,
        ),
      ),
    );
    expect(closedSaveAttempts).toEqual(["raydium-paper-close-fails"]);
    expect(openedSaveAttempts).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      positionId: "raydium-paper-close-fails",
      closedAt: null,
    });
    expect(rows.some((row) => row.poolAddress === secondPool)).toBe(false);
  }, 15_000);

  it("never lets a slow Raydium paper refresh delay the Meteora scan cycle", async () => {
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.never,
      getTopPools: () => Effect.never,
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      raydium,
      configOverrides: { watchlistPools: [], ...PAPER_CONFIG_OVERRIDES },
    });
    const startedAt = Date.now();
    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            yield* runProgramCycle(program, { fallbackMs: 5_000, settleMs: 0 });
          }),
          layer,
        ),
      ),
    );
    expect(Date.now() - startedAt).toBeLessThan(2_500);
  }, 15_000);

  it("does not run when PAPER_TRADING=false even if RAYDIUM_PAPER_ENABLED=true", async () => {
    let calls = 0;
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.sync(() => {
          calls += 1;
          return [paperObservation()];
        }),
    };
    const adapterCalls: string[] = [];
    const layer = makePaperLayer({
      raydium,
      adapterCalls,
      configOverrides: { paperTrading: false, watchlistPools: [] },
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return yield* db.getRaydiumPaperPositions();
          }),
          layer,
        ),
      ),
    );
    expect(calls).toBe(0);
    expect(rows).toEqual([]);
  }, 15_000);

  it("is a no-op when RAYDIUM_PAPER_ENABLED is false (default)", async () => {
    let calls = 0;
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.sync(() => {
          calls += 1;
          return [paperObservation()];
        }),
    };
    const layer = makePaperLayer({
      raydium,
      adapterCalls: [],
      configOverrides: { raydiumPaperEnabled: false },
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return yield* db.getRaydiumPaperPositions();
          }),
          layer,
        ),
      ),
    );
    expect(calls).toBe(0);
    expect(rows).toEqual([]);
  }, 15_000);

  it("skips the lane when reading the paper book fails (never resets cash/cap to empty)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let topCalls = 0;
    let saveCalls = 0;
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.sync(() => {
          topCalls += 1;
          return [paperObservation()];
        }),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      raydium,
      configOverrides: {
        watchlistPools: [],
        ...PAPER_CONFIG_OVERRIDES,
      },
      wrapDb: () => ({
        getRaydiumPaperPositions: () => Effect.fail(new Error("disk read failed")),
        saveRaydiumPaperPositionIfResetGeneration: () =>
          Effect.sync(() => {
            saveCalls += 1;
            return true;
          }),
      }),
    });
    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
          }),
          layer,
        ),
      ),
    );
    expect(topCalls).toBe(0);
    expect(saveCalls).toBe(0);
  }, 15_000);

  it("fails open when provider returns nothing or a paper row write fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const emptyProvider: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () => Effect.succeed([]),
    };
    const emptyLayer = makePaperLayer({
      raydium: emptyProvider,
      adapterCalls: [],
      configOverrides: { watchlistPools: [] },
    });
    const emptyRows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return yield* db.getRaydiumPaperPositions();
          }),
          emptyLayer,
        ),
      ),
    );
    expect(emptyRows).toEqual([]);

    const failingWrite = paperObservation();
    const provider: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () => Effect.succeed([failingWrite]),
    };
    const base = makeAdapter({});
    let writeAttempts = 0;
    const failingLayer = makeTestLayer({
      adapter: base,
      raydium: provider,
      configOverrides: {
        watchlistPools: [],
        ...PAPER_CONFIG_OVERRIDES,
      },
      wrapDb: () => ({
        getRaydiumPaperPositions: () => Effect.succeed([]),
        saveRaydiumPaperPositionIfResetGeneration: () => {
          writeAttempts += 1;
          return Effect.fail(new Error("disk full"));
        },
      }),
    });
    const writeFailRows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<RaydiumPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            yield* waitForCondition(() => writeAttempts > 0);
            return yield* db.getRaydiumPaperPositions();
          }),
          failingLayer,
        ),
      ),
    );
    expect(writeFailRows).toEqual([]);
  }, 15_000);

  it("aborts an in-flight refresh when the paper book is reset during observation fetch", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = mkdtempSync(path.join(tmpdir(), "prism-raydium-paper-reset-"));
    const dbPath = path.join(dir, "paper.db");
    let deletedDuringRefresh = -1;
    const raydium: RaydiumMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.sync(() => {
          deletedDuringRefresh = resetRaydiumPaperBook(dbPath);
          return [paperObservation({ price: 130 })];
        }),
    };
    try {
      const layer = makeTestLayer({
        adapter: makeAdapter({}),
        raydium,
        dbPath,
        configOverrides: { watchlistPools: [], ...PAPER_CONFIG_OVERRIDES },
      });
      const rows = await Effect.runPromise(
        asOwner<Effect.Effect<ReadonlyArray<RaydiumPaperPositionRecord>, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              const db = yield* DbService;
              const now = Date.now();
              yield* db.saveRaydiumPaperPosition(
                makePaperPosition({
                  positionId: "raydium-paper-stale-refresh",
                  openedAt: now - 60_000,
                  lastAccruedAt: now - 60_000,
                }),
              );
              yield* runProgramCycle(program, { fallbackMs: 5_000, settleMs: 100 });
              yield* waitForCondition(() => deletedDuringRefresh === 1);
              yield* Effect.sleep(100);
              return yield* db.getRaydiumPaperPositions();
            }),
            layer,
          ),
        ),
      );
      expect(deletedDuringRefresh).toBe(1);
      expect(rows).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
