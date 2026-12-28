import { describe, expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AppConfig } from "../engine/config-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { program } from "../engine/program.js";
import { DbLive, readOrcaPaperBookReadOnly, resetOrcaPaperBook } from "../engine/db-service.js";
import type { OrcaPoolObservation } from "../engine/orca-market-service.js";
import {
  AuditService,
  DbService,
  type AdapterApi,
  type OrcaMarketApi,
} from "../engine/services.js";
import type { OrcaPaperPositionRecord } from "../engine/types.js";
import { asOwner, makeAdapter, makePool, makeTestLayer, runProgramCycle } from "./helpers.js";

const METEORA_POOL = "MeteoraScanPool2222222222222222222222222222";
const ORCA_POOL = "OrcaWhirlpoolPool111111111111111111111111111";
const FIXED_OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");

function orcaObservation(overrides: Partial<OrcaPoolObservation> = {}): OrcaPoolObservation {
  return {
    protocol: "orca",
    venue: "orca-whirlpool",
    poolAddress: ORCA_POOL,
    pairName: "SOL/USDC",
    tokenX: { mint: SOL_MINT, symbol: "SOL", decimals: 9 },
    tokenY: {
      mint: USDC_MINT,
      symbol: "USDC",
      decimals: 6,
    },
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeAprPct: 800,
    feeRatePpm: 400,
    tickSpacing: 4,
    currentTick: 0,
    sqrtPriceX64: "18446744073709551616",
    activeLiquidity: "253850031014081",
    adaptiveFee: false,
    hasWarning: false,
    warnings: [],
    priceNative: 100,
    tokenXPriceUsd: 1,
    tokenYPriceUsd: 100,
    poolCreatedAtMs: FIXED_OBSERVED_AT - 96 * 3_600_000,
    poolAgeHours: 96,
    observedAt: FIXED_OBSERVED_AT,
    statsSource: "orca-api-v2",
    ...overrides,
  };
}

function makePaperPosition(
  overrides: Partial<OrcaPaperPositionRecord> = {},
): OrcaPaperPositionRecord {
  return {
    positionId: "orca-paper-seeded",
    poolAddress: ORCA_POOL,
    venue: "orca-whirlpool",
    pairName: "SOL/USDC",
    tokenXMint: SOL_MINT,
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: USDC_MINT,
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 100,
    entryQuotePriceUsd: null,
    entryTick: 0,
    lowerTick: null,
    upperTick: null,
    tickSpacing: 4,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 800,
    entryTvlUsd: 500_000,
    entryFeeRatePpm: 400,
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
    readonly getOrcaPaperPositions: () => Effect.Effect<
      ReadonlyArray<OrcaPaperPositionRecord>,
      Error
    >;
  },
  done: (rows: ReadonlyArray<OrcaPaperPositionRecord>) => boolean,
  timeoutMs = 5_000,
): Effect.Effect<ReadonlyArray<OrcaPaperPositionRecord>, Error> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    let rows = yield* db.getOrcaPaperPositions();
    while (!done(rows) && Date.now() < deadline) {
      yield* Effect.sleep(25);
      rows = yield* db.getOrcaPaperPositions();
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
  orcaPaperEnabled: true,
  orcaPaperPortfolioUsd: 1_000,
  orcaPaperEntrySizeUsd: 100,
  orcaPaperMaxOpenPositions: 2,
  orcaPaperTopK: 5,
  orcaPaperRefreshIntervalMs: 10_000,
  orcaPaperMinTvlUsd: 20_000,
  orcaPaperMinFeeAprPct: 50,
  orcaPaperMinPoolAgeHours: 24,
  orcaPaperRangeHalfWidthPct: 0.15,
  orcaPaperTakeProfitPct: 0.1,
  orcaPaperStopLossPct: 0.15,
  orcaPaperMaxHoldHours: 12,
} as const;

describe("Orca paper ledger DB + read-only report helper", () => {
  it("round-trips rows, enforces one-open-per-pool, and reads back readonly", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-orca-paper-db-"));
    const dbPath = path.join(dir, "paper.db");
    try {
      const outcome = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.saveOrcaPaperPosition(makePaperPosition({ entryQuotePriceUsd: 150 }));
            yield* db.saveOrcaPaperPosition(
              makePaperPosition({
                positionId: "orca-paper-closed",
                poolAddress: "OtherOrcaPool1111111111111111111111111111",
                closedAt: FIXED_OBSERVED_AT + 1_000,
                closeReason: "take-profit",
                realizedPnlUsd: 4.5,
              }),
            );
            const duplicateOpen = yield* Effect.result(
              db.saveOrcaPaperPosition(makePaperPosition({ positionId: "dup-open" })),
            );
            const rows = yield* db.getOrcaPaperPositions();
            return { rows, duplicateOpen: duplicateOpen._tag };
          }),
          DbLive(dbPath),
        ),
      );
      expect(outcome.rows).toHaveLength(2);
      expect(outcome.rows.find((r) => r.positionId === "orca-paper-seeded")).toMatchObject({
        poolAddress: ORCA_POOL,
        venue: "orca-whirlpool",
        entryQuotePriceUsd: 150,
        tickSpacing: 4,
        closedAt: null,
      });
      expect(outcome.duplicateOpen).toBe("Failure");
      expect(readOrcaPaperBookReadOnly(dbPath)).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("readonly helper returns [] on a missing table without creating/migrating", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-orca-paper-readonly-"));
    const dbPath = path.join(dir, "empty.db");
    try {
      const db = new Database(dbPath);
      db.run("CREATE TABLE pool_snapshots (id INTEGER PRIMARY KEY)");
      db.close();
      expect(readOrcaPaperBookReadOnly(dbPath)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("engine Orca paper lane E2E (isolated, paper-only)", () => {
  function makePaperLayer(input: {
    readonly orca: OrcaMarketApi;
    readonly adapterCalls: string[];
    readonly configOverrides?: Partial<AppConfig>;
    readonly wrapDb?: NonNullable<Parameters<typeof makeTestLayer>[0]["wrapDb"]>;
  }) {
    const baseAdapter = makeAdapter({ [METEORA_POOL]: makePool({ address: METEORA_POOL }) });
    const adapter: AdapterApi = {
      ...baseAdapter,
      getPoolState: (poolAddress, opts) => {
        input.adapterCalls.push(poolAddress);
        return baseAdapter.getPoolState(poolAddress, opts);
      },
    };
    const layerOpts: Parameters<typeof makeTestLayer>[0] = {
      adapter,
      orca: input.orca,
      configOverrides: {
        watchlistPools: [METEORA_POOL],
        minPoolTvlUsd: 1_000_000,
        ...PAPER_CONFIG_OVERRIDES,
        ...input.configOverrides,
      },
    };
    if (input.wrapDb !== undefined) layerOpts.wrapDb = input.wrapDb;
    return makeTestLayer(layerOpts);
  }

  it("opens a simulated Orca position while live adapter, Meteora positions and audit stay untouched", async () => {
    const topRequests: number[] = [];
    const orca: OrcaMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: (limit) =>
        Effect.sync(() => {
          topRequests.push(limit);
          return [orcaObservation()];
        }),
    };
    const adapterCalls: string[] = [];
    const layer = makePaperLayer({ orca, adapterCalls });
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly paperRows: ReadonlyArray<OrcaPaperPositionRecord>;
            readonly meteoraPositions: ReadonlyArray<{ poolAddress: string }>;
            readonly orcaAudit: ReadonlyArray<{ poolAddress: string }>;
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
                (p) => p.poolAddress === ORCA_POOL,
              ),
              orcaAudit: (yield* audit.getRecentDecisions(200)).filter(
                (d) => d.poolAddress === ORCA_POOL,
              ),
            };
          }),
          layer,
        ),
      ),
    );
    expect(result.paperRows).toHaveLength(1);
    expect(result.paperRows[0]).toMatchObject({
      poolAddress: ORCA_POOL,
      venue: "orca-whirlpool",
      pairName: "SOL/USDC",
      depositedUsd: 100,
      currentValueUsd: 100,
      closedAt: null,
    });
    expect(topRequests).toEqual([5]);
    expect(adapterCalls).toContain(METEORA_POOL);
    expect(adapterCalls).not.toContain(ORCA_POOL);
    expect(result.meteoraPositions).toHaveLength(0);
    expect(result.orcaAudit).toHaveLength(0);
  }, 15_000);

  it("fetches configured ORCA_PAPER_POOLS by address instead of the top list", async () => {
    const fetched: string[] = [];
    let topCalls = 0;
    const orca: OrcaMarketApi = {
      getPool: (addr) =>
        Effect.sync(() => {
          fetched.push(addr);
          return orcaObservation({ poolAddress: addr });
        }),
      getTopPools: () =>
        Effect.sync(() => {
          topCalls += 1;
          return [];
        }),
    };
    const layer = makePaperLayer({
      orca,
      adapterCalls: [],
      // SAFETY: orcaPaperPools is an AppConfig field; the literal satisfies Partial<AppConfig>.
      configOverrides: { orcaPaperPools: [ORCA_POOL] } as Partial<AppConfig>,
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<OrcaPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return yield* waitForPaperRows(yield* DbService, (rows) => rows.length === 1);
          }),
          layer,
        ),
      ),
    );
    expect(fetched).toContain(ORCA_POOL);
    expect(topCalls).toBe(0);
    expect(rows).toHaveLength(1);
  }, 15_000);

  it("is a no-op when ORCA_PAPER_ENABLED=false or PAPER_TRADING=false (negative controls)", async () => {
    for (const overrides of [
      { orcaPaperEnabled: false },
      { orcaPaperEnabled: true, paperTrading: false },
    ] as const) {
      let calls = 0;
      const orca: OrcaMarketApi = {
        getPool: () => Effect.succeed(null),
        getTopPools: () =>
          Effect.sync(() => {
            calls += 1;
            return [orcaObservation()];
          }),
      };
      const layer = makePaperLayer({
        orca,
        adapterCalls: [],
        // SAFETY: overrides carries only AppConfig fields (orcaPaperEnabled/paperTrading).
        configOverrides: { watchlistPools: [], ...overrides } as Partial<AppConfig>,
      });
      const rows = await Effect.runPromise(
        asOwner<Effect.Effect<ReadonlyArray<OrcaPaperPositionRecord>, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              yield* runProgramCycle(program, { fallbackMs: 5_000 });
              return yield* (yield* DbService).getOrcaPaperPositions();
            }),
            layer,
          ),
        ),
      );
      expect(calls).toBe(0);
      expect(rows).toEqual([]);
    }
  }, 20_000);

  it("timebox-closes an overdue position when all observations are missing (restart-safe)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const orca: OrcaMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () => Effect.succeed([]),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      orca,
      configOverrides: { watchlistPools: [], ...PAPER_CONFIG_OVERRIDES },
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<OrcaPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const now = Date.now();
            yield* db.saveOrcaPaperPosition(
              makePaperPosition({
                positionId: "orca-paper-overdue",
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
    expect(rows[0]).toMatchObject({ positionId: "orca-paper-overdue", closeReason: "timebox" });
    expect(Number.isFinite(rows[0]!.realizedPnlUsd)).toBe(true);
  }, 15_000);

  it("skips the lane when reading the paper book fails (never resets cash/cap to empty)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let topCalls = 0;
    let saveCalls = 0;
    const orca: OrcaMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.sync(() => {
          topCalls += 1;
          return [orcaObservation()];
        }),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      orca,
      configOverrides: { watchlistPools: [], ...PAPER_CONFIG_OVERRIDES },
      wrapDb: () => ({
        getOrcaPaperPositions: () => Effect.fail(new Error("disk read failed")),
        saveOrcaPaperPositionIfResetGeneration: () =>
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

  it("does not spend capacity released by a close whose persistence failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = Date.now();
    const secondPool = "OrcaPaperSecondPool111111111111111111111111";
    const orca: OrcaMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.succeed([
          orcaObservation({ priceNative: 130 }),
          orcaObservation({ poolAddress: secondPool, pairName: "SECOND/USDC", priceNative: 10 }),
        ]),
    };
    const openedSaveAttempts: string[] = [];
    const closedSaveAttempts: string[] = [];
    let seededId = "";
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      orca,
      configOverrides: {
        watchlistPools: [],
        ...PAPER_CONFIG_OVERRIDES,
        orcaPaperPortfolioUsd: 100,
        orcaPaperEntrySizeUsd: 100,
        orcaPaperMaxOpenPositions: 1,
        orcaPaperTakeProfitPct: 0.02,
      },
      wrapDb: (base) => ({
        saveOrcaPaperPositionIfResetGeneration: (position, generation) => {
          if (position.closedAt === null && position.positionId !== seededId) {
            openedSaveAttempts.push(position.positionId);
          }
          if (position.closedAt !== null) {
            closedSaveAttempts.push(position.positionId);
            return Effect.fail(new Error("close write failed"));
          }
          return base.saveOrcaPaperPositionIfResetGeneration(position, generation);
        },
      }),
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<OrcaPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const seeded = makePaperPosition({
              positionId: "orca-paper-close-fails",
              openedAt: now - 60_000,
              lastAccruedAt: now - 60_000,
            });
            seededId = seeded.positionId;
            yield* db.saveOrcaPaperPosition(seeded);
            yield* runProgramCycle(program, { fallbackMs: 5_000, settleMs: 100 });
            yield* waitForCondition(() => closedSaveAttempts.length > 0);
            return yield* db.getOrcaPaperPositions();
          }),
          layer,
        ),
      ),
    );
    expect(openedSaveAttempts).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ positionId: "orca-paper-close-fails", closedAt: null });
  }, 15_000);

  it("fails open when the provider returns nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const orca: OrcaMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () => Effect.succeed([]),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      orca,
      configOverrides: { watchlistPools: [], ...PAPER_CONFIG_OVERRIDES },
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<OrcaPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            return yield* (yield* DbService).getOrcaPaperPositions();
          }),
          layer,
        ),
      ),
    );
    expect(rows).toEqual([]);
  }, 15_000);

  it("logs and excludes a failed paper row write instead of reporting it as opened", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = Date.now();
    const secondPool = "OrcaPaperWriteFailPool11111111111111111111111";
    const orca: OrcaMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.succeed([
          orcaObservation({ feeAprPct: 900 }),
          orcaObservation({
            poolAddress: secondPool,
            pairName: "SECOND/USDC",
            feeAprPct: 800,
            priceNative: 10,
          }),
        ]),
    };
    let saveAttempts = 0;
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      orca,
      configOverrides: { watchlistPools: [], ...PAPER_CONFIG_OVERRIDES },
      wrapDb: (base) => ({
        saveOrcaPaperPositionIfResetGeneration: (position, generation) => {
          saveAttempts += 1;
          if (saveAttempts === 2) return Effect.fail(new Error("disk full"));
          return base.saveOrcaPaperPositionIfResetGeneration(position, generation);
        },
      }),
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<OrcaPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            yield* runProgramCycle(program, { fallbackMs: 5_000, settleMs: 100 });
            yield* waitForCondition(() => saveAttempts >= 2);
            return yield* (yield* DbService).getOrcaPaperPositions();
          }),
          layer,
        ),
      ),
    );
    expect(saveAttempts).toBe(2);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.openedAt).toBeGreaterThan(now - 1_000);
  }, 15_000);

  it("aborts an in-flight refresh when the paper book is reset during observation fetch", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = mkdtempSync(path.join(tmpdir(), "prism-orca-paper-reset-"));
    const dbPath = path.join(dir, "paper.db");
    let deletedDuringRefresh = -1;
    const orca: OrcaMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.sync(() => {
          deletedDuringRefresh = resetOrcaPaperBook(dbPath);
          return [orcaObservation({ priceNative: 130 })];
        }),
    };
    try {
      const layer = makeTestLayer({
        adapter: makeAdapter({}),
        orca,
        dbPath,
        configOverrides: { watchlistPools: [], ...PAPER_CONFIG_OVERRIDES },
      });
      const rows = await Effect.runPromise(
        asOwner<Effect.Effect<ReadonlyArray<OrcaPaperPositionRecord>, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              const db = yield* DbService;
              const now = Date.now();
              yield* db.saveOrcaPaperPosition(
                makePaperPosition({
                  positionId: "orca-paper-stale-refresh",
                  openedAt: now - 60_000,
                  lastAccruedAt: now - 60_000,
                }),
              );
              yield* runProgramCycle(program, { fallbackMs: 5_000, settleMs: 100 });
              yield* waitForCondition(() => deletedDuringRefresh === 1);
              yield* Effect.sleep(100);
              return yield* db.getOrcaPaperPositions();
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
