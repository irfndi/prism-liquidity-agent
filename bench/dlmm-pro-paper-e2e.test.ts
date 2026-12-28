import { afterAll, describe, expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { DlmmProMarketLive } from "../engine/dlmm-pro-market-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { program } from "../engine/program.js";
import {
  DbLive,
  readDlmmProPaperBookReadOnly,
  resetDlmmProPaperBook,
} from "../engine/db-service.js";
import { summarizeDlmmProPaperBook } from "../engine/dlmm-pro-paper-service.js";
import {
  AuditService,
  DbService,
  DlmmProMarketService,
  type AdapterApi,
  type DlmmProMarketApi,
  type DlmmProPoolObservation,
} from "../engine/services.js";
import type { DlmmProPaperPositionRecord } from "../engine/types.js";
import type { FeeSchedule } from "../engine/pool-kind.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makePool,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

const METEORA_POOL = "MeteoraScanPool2222222222222222222222222222";
const PRO_POOL = "DlmmProE2ePool111111111111111111111111111111";
const FIXED_OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const FIXED_SCHEDULE: FeeSchedule = { mode: "fixed", cliffFeePct: 1, floorFeePct: 1 };
const FIXED_APR = (100_000 * 0.01 * 365 * 100) / 500_000;
const REAL_DLMM_PRO_POOL = "2PraS1oYLZX24eT96wbCEosd7GHULPAiMoF7sj1HDjkF";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_DLMM_PRO_FIXTURE = path.join(__dirname, "fixtures", "dlmm-pro", "pool-sol-usdc.json");
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const ARTIFACT_PATH = path.join(ARTIFACT_DIR, "dlmm-pro-paper-cli.json");
const tempRoot = mkdtempSync(path.join(tmpdir(), "prism-dlmm-pro-paper-e2e-"));
const cliCases: Array<{
  readonly args: ReadonlyArray<string>;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> = [];

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  writeFileSync(
    ARTIFACT_PATH,
    JSON.stringify({ command: "prism dlmm-pro-paper", cases: cliCases }, null, 2),
  );
});

function observation(overrides: Partial<DlmmProPoolObservation> = {}): DlmmProPoolObservation {
  return {
    protocol: "dlmm-pro",
    venue: "meteora-dlmm-pro",
    poolAddress: PRO_POOL,
    pairName: "SOL/USDC",
    tokenX: { mint: SOL_MINT, symbol: "SOL", decimals: 9 },
    tokenY: { mint: USDC_MINT, symbol: "USDC", decimals: 6 },
    priceNative: 1_000,
    currentTick: 0,
    tickSpacing: 4,
    spacingBps: 4,
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeSchedule: FIXED_SCHEDULE,
    activationTimeMs: FIXED_OBSERVED_AT - 96 * 3_600_000,
    isActive: true,
    circuitBreakerTripped: false,
    actionsDisabled: false,
    poolEnterEligibility: { eligible: true, reasons: [] },
    supportsNativeLimitOrders: true,
    feePctNow: 1,
    expectedAverageFeePct: 1,
    expectedFeeAprPct: FIXED_APR,
    expectedFees24hUsd: 1_000,
    tokenXPriceUsd: 100,
    tokenYPriceUsd: 1,
    poolCreatedAtMs: FIXED_OBSERVED_AT - 96 * 3_600_000,
    poolAgeHours: 96,
    observedAt: FIXED_OBSERVED_AT,
    holdHorizonMs: 12 * 3_600_000,
    statsSource: "dlmm-pro-api",
    warnings: [],
    ...overrides,
  };
}

function makePaperPosition(
  overrides: Partial<DlmmProPaperPositionRecord> = {},
): DlmmProPaperPositionRecord {
  return {
    positionId: "dlmm-pro-paper-seeded",
    poolAddress: PRO_POOL,
    venue: "meteora-dlmm-pro",
    pairName: "SOL/USDC",
    tokenXMint: SOL_MINT,
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: USDC_MINT,
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 1_000,
    entryQuotePriceUsd: 1,
    entryTick: 0,
    lowerTick: -1_628,
    upperTick: 1_400,
    tickSpacing: 4,
    lowerPrice: 850,
    upperPrice: 1_150,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: FIXED_APR,
    entryTvlUsd: 500_000,
    entryFeeRatePpm: 10_000,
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
    readonly getDlmmProPaperPositions: () => Effect.Effect<
      ReadonlyArray<DlmmProPaperPositionRecord>,
      Error
    >;
  },
  done: (rows: ReadonlyArray<DlmmProPaperPositionRecord>) => boolean,
  timeoutMs = 5_000,
): Effect.Effect<ReadonlyArray<DlmmProPaperPositionRecord>, Error> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    let rows = yield* db.getDlmmProPaperPositions();
    while (!done(rows) && Date.now() < deadline) {
      yield* Effect.sleep(25);
      rows = yield* db.getDlmmProPaperPositions();
    }
    return rows;
  });
}

const PAPER_CONFIG_OVERRIDES = {
  dlmmProPaperEnabled: true,
  dlmmProPaperPortfolioUsd: 1_000,
  dlmmProPaperEntrySizeUsd: 100,
  dlmmProPaperMaxOpenPositions: 2,
  dlmmProPaperTopK: 5,
  dlmmProPaperRefreshIntervalMs: 10_000,
  dlmmProPaperMinTvlUsd: 20_000,
  dlmmProPaperMinFeeAprPct: 50,
  dlmmProPaperMinPoolAgeHours: 24,
  dlmmProPaperHoldHorizonHours: 12,
  dlmmProPaperRangeHalfWidthPct: 0.15,
  dlmmProPaperTakeProfitPct: 0.1,
  dlmmProPaperStopLossPct: 0.15,
  dlmmProPaperMaxHoldHours: 12,
} as const;

describe("DLMM Pro paper ledger DB + read-only helpers", () => {
  it("round-trips rows, enforces one-open-per-pool, resets only its table, and reads readonly", async () => {
    const dir = mkdtempSync(path.join(tempRoot, "db-"));
    const dbPath = path.join(dir, "paper.db");
    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.saveDlmmProPaperPosition(makePaperPosition({ entryQuotePriceUsd: 150 }));
          yield* db.saveDlmmProPaperPosition(
            makePaperPosition({
              positionId: "dlmm-pro-paper-closed",
              poolAddress: "OtherDlmmProPool1111111111111111111111111",
              closedAt: FIXED_OBSERVED_AT + 1_000,
              closeReason: "take-profit",
              realizedPnlUsd: 4.5,
            }),
          );
          const duplicateOpen = yield* Effect.result(
            db.saveDlmmProPaperPosition(makePaperPosition({ positionId: "dup-open" })),
          );
          const rows = yield* db.getDlmmProPaperPositions();
          return { rows, duplicateOpen: duplicateOpen._tag };
        }),
        DbLive(dbPath),
      ),
    );
    expect(outcome.rows).toHaveLength(2);
    expect(outcome.rows.find((row) => row.positionId === "dlmm-pro-paper-seeded")).toMatchObject({
      poolAddress: PRO_POOL,
      venue: "meteora-dlmm-pro",
      entryQuotePriceUsd: 150,
      tickSpacing: 4,
      closedAt: null,
    });
    expect(outcome.duplicateOpen).toBe("Failure");
    expect(readDlmmProPaperBookReadOnly(dbPath)).toHaveLength(2);
    expect(resetDlmmProPaperBook(dbPath)).toBe(2);
    expect(readDlmmProPaperBookReadOnly(dbPath)).toEqual([]);
    // Missing DB/table never gets created or migrated by read/reset helpers.
    const missingPath = path.join(dir, "missing.db");
    expect(resetDlmmProPaperBook(missingPath)).toBe(0);
    expect(existsSync(missingPath)).toBe(false);
  });

  it("readonly helper returns [] on a missing table and reset leaves it untouched", () => {
    const dir = mkdtempSync(path.join(tempRoot, "legacy-"));
    const dbPath = path.join(dir, "empty.db");
    const legacy = new Database(dbPath);
    legacy.run("CREATE TABLE pool_snapshots (id INTEGER PRIMARY KEY)");
    legacy.close();
    expect(readDlmmProPaperBookReadOnly(dbPath)).toEqual([]);
    expect(resetDlmmProPaperBook(dbPath)).toBe(0);
    const verify = new Database(dbPath, { readonly: true });
    const tables = verify
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      )
      .all();
    verify.close();
    expect(tables.map((table) => table.name)).toEqual(["pool_snapshots"]);
  });
});

describe("engine DLMM Pro paper lane E2E (isolated, paper-only)", () => {
  function makePaperLayer(input: {
    readonly dlmmPro: DlmmProMarketApi;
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
      dlmmPro: input.dlmmPro,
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

  it("opens a simulated DLMM Pro position while live adapter, Meteora positions and audit stay untouched", async () => {
    const topRequests: number[] = [];
    const dlmmPro: DlmmProMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: (limit) =>
        Effect.sync(() => {
          topRequests.push(limit);
          return [observation()];
        }),
    };
    const adapterCalls: string[] = [];
    const layer = makePaperLayer({ dlmmPro, adapterCalls });
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly paperRows: ReadonlyArray<DlmmProPaperPositionRecord>;
            readonly meteoraPositions: ReadonlyArray<{ poolAddress: string }>;
            readonly proAudit: ReadonlyArray<{ poolAddress: string }>;
            readonly orcaRows: ReadonlyArray<unknown>;
            readonly raydiumRows: ReadonlyArray<unknown>;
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
                (position) => position.poolAddress === PRO_POOL,
              ),
              proAudit: (yield* audit.getRecentDecisions(200)).filter(
                (decision) => decision.poolAddress === PRO_POOL,
              ),
              orcaRows: yield* db.getOrcaPaperPositions(),
              raydiumRows: yield* db.getRaydiumPaperPositions(),
            };
          }),
          layer,
        ),
      ),
    );
    expect(result.paperRows).toHaveLength(1);
    expect(result.paperRows[0]).toMatchObject({
      poolAddress: PRO_POOL,
      venue: "meteora-dlmm-pro",
      pairName: "SOL/USDC",
      depositedUsd: 100,
      currentValueUsd: 100,
      closedAt: null,
    });
    expect(result.paperRows[0]?.entryFeeAprPct).toBeCloseTo(FIXED_APR, 8);
    expect(topRequests).toEqual([5]);
    expect(adapterCalls).toContain(METEORA_POOL);
    expect(adapterCalls).not.toContain(PRO_POOL);
    expect(result.meteoraPositions).toHaveLength(0);
    expect(result.proAudit).toHaveLength(0);
    expect(result.orcaRows).toEqual([]);
    expect(result.raydiumRows).toEqual([]);
  }, 20_000);

  it("fetches configured DLMM_PRO_PAPER_POOLS by address instead of the top list", async () => {
    const fetched: string[] = [];
    let topCalls = 0;
    const dlmmPro: DlmmProMarketApi = {
      getPool: (addr) =>
        Effect.sync(() => {
          fetched.push(addr);
          return observation({ poolAddress: addr });
        }),
      getTopPools: () =>
        Effect.sync(() => {
          topCalls += 1;
          return [];
        }),
    };
    const layer = makePaperLayer({
      dlmmPro,
      adapterCalls: [],
      configOverrides: { dlmmProPaperPools: [PRO_POOL] },
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DlmmProPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
            const db = yield* DbService;
            return yield* waitForPaperRows(db, (rows) => rows.length === 1);
          }),
          layer,
        ),
      ),
    );
    expect(fetched).toContain(PRO_POOL);
    expect(topCalls).toBe(0);
    expect(rows).toHaveLength(1);
  }, 20_000);

  it("opens a paper position from the real captured DLMM Pro payload through the live market layer", async () => {
    const realPayload = readFileSync(REAL_DLMM_PRO_FIXTURE, "utf8");
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (!url.includes("/pools/")) {
        return new Response("unexpected URL", { status: 404 });
      }
      return new Response(realPayload, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    try {
      const config = defaultAppConfig({
        ...PAPER_CONFIG_OVERRIDES,
        dlmmProPaperPools: [REAL_DLMM_PRO_POOL],
        dlmmProPaperMinTvlUsd: 1_000,
      });
      const liveMarket = await Effect.runPromise(
        Effect.gen(function* () {
          return yield* DlmmProMarketService;
        }).pipe(
          Effect.provide(Layer.provide(DlmmProMarketLive, Layer.succeed(ConfigService, config))),
        ),
      );
      const observation = await Effect.runPromise(liveMarket.getPool(REAL_DLMM_PRO_POOL));
      if (observation === null) expect.fail("real payload must produce an observation");
      expect(observation.tickSpacing).toBe(1);
      expect(observation.currentTick).toBe(-28_050);
      expect(observation.feePctNow).toBe(0.01);
      expect(observation.isActive).toBe(true);
      expect(observation.poolEnterEligibility.eligible).toBe(true);
      expect(observation.poolAgeHours ?? 0).toBeGreaterThan(24);

      const layer = makePaperLayer({
        dlmmPro: liveMarket,
        adapterCalls: [],
        configOverrides: {
          dlmmProPaperPools: [REAL_DLMM_PRO_POOL],
          dlmmProPaperMinTvlUsd: 1_000,
        },
      });
      const rows = await Effect.runPromise(
        asOwner<Effect.Effect<ReadonlyArray<DlmmProPaperPositionRecord>, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              yield* runProgramCycle(program, { fallbackMs: 10_000 });
              const db = yield* DbService;
              return yield* waitForPaperRows(db, (rows) => rows.length === 1);
            }),
            layer,
          ),
        ),
      );
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (row === undefined) return;
      expect(row.poolAddress).toBe(REAL_DLMM_PRO_POOL);
      expect(row.pairName).toBe("SOL/USDC");
      expect(row.entryTick).toBe(-28_050);
      expect(row.tickSpacing).toBe(1);
      expect(row.entryFeeRatePpm).toBe(100);
      expect(row.entryFeeAprPct ?? 0).toBeGreaterThan(50);
      expect(row.entryTvlUsd).toBeCloseTo(1_549.1149414941865, 6);
      expect(row.entryPoolAgeHours ?? 0).toBeGreaterThan(24);
      expect(row.lowerTick).not.toBeNull();
      expect(row.upperTick).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30_000);

  it("rejects unactivated, circuit-broken, and cliff-fee pools with no paper rows", async () => {
    const cliffSchedule: FeeSchedule = {
      mode: "time_linear",
      cliffFeePct: 1,
      floorFeePct: 0,
      periodSeconds: 3_600,
      decayPerPeriodPct: 0.5,
    };
    const rejectedObservations: ReadonlyArray<DlmmProPoolObservation> = [
      observation({
        isActive: false,
        poolEnterEligibility: { eligible: false, reasons: ["deposits not confirmed open"] },
      }),
      observation({
        circuitBreakerTripped: true,
        poolEnterEligibility: {
          eligible: false,
          reasons: ["remove-liquidity not confirmed enabled (circuit breaker)"],
        },
      }),
      observation({
        feeSchedule: cliffSchedule,
        activationTimeMs: FIXED_OBSERVED_AT,
        fees24hUsd: 100_000,
      }),
    ];
    for (const rejected of rejectedObservations) {
      const layer = makePaperLayer({
        dlmmPro: {
          getPool: () => Effect.succeed(rejected),
          getTopPools: () => Effect.succeed([rejected]),
        },
        adapterCalls: [],
      });
      const rows = await Effect.runPromise(
        asOwner<Effect.Effect<ReadonlyArray<DlmmProPaperPositionRecord>, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              yield* runProgramCycle(program, { fallbackMs: 5_000 });
              return yield* (yield* DbService).getDlmmProPaperPositions();
            }),
            layer,
          ),
        ),
      );
      expect(rows).toEqual([]);
    }
  }, 30_000);

  it("is a no-op when DLMM_PRO_PAPER_ENABLED=false or PAPER_TRADING=false (negative controls)", async () => {
    for (const overrides of [
      { dlmmProPaperEnabled: false },
      { dlmmProPaperEnabled: true, paperTrading: false },
    ] as const) {
      let calls = 0;
      const dlmmPro: DlmmProMarketApi = {
        getPool: () => Effect.succeed(null),
        getTopPools: () =>
          Effect.sync(() => {
            calls += 1;
            return [observation()];
          }),
      };
      const layer = makePaperLayer({
        dlmmPro,
        adapterCalls: [],
        configOverrides: { watchlistPools: [], ...overrides },
      });
      const rows = await Effect.runPromise(
        asOwner<Effect.Effect<ReadonlyArray<DlmmProPaperPositionRecord>, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              yield* runProgramCycle(program, { fallbackMs: 5_000 });
              return yield* (yield* DbService).getDlmmProPaperPositions();
            }),
            layer,
          ),
        ),
      );
      expect(calls).toBe(0);
      expect(rows).toEqual([]);
    }
  }, 25_000);

  it("timebox-closes an overdue position when all observations are missing (restart-safe)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dlmmPro: DlmmProMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () => Effect.succeed([]),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      dlmmPro,
      configOverrides: { watchlistPools: [], ...PAPER_CONFIG_OVERRIDES },
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DlmmProPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const now = Date.now();
            yield* db.saveDlmmProPaperPosition(
              makePaperPosition({
                positionId: "dlmm-pro-paper-overdue",
                openedAt: now - 13 * 3_600_000,
                lastAccruedAt: now - 60_000,
                currentValueUsd: 101,
                cumulativeFeesUsd: 0.25,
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
      positionId: "dlmm-pro-paper-overdue",
      closeReason: "timebox",
    });
    expect(Number.isFinite(rows[0]?.realizedPnlUsd)).toBe(true);
  }, 20_000);

  it("skips the lane when reading the paper book fails and when close persistence fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let topCalls = 0;
    let saveCalls = 0;
    const dlmmPro: DlmmProMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.sync(() => {
          topCalls += 1;
          return [observation()];
        }),
    };
    const failingRead = makeTestLayer({
      adapter: makeAdapter({}),
      dlmmPro,
      configOverrides: { watchlistPools: [], ...PAPER_CONFIG_OVERRIDES },
      wrapDb: () => ({
        getDlmmProPaperPositions: () => Effect.fail(new Error("disk read failed")),
        saveDlmmProPaperPosition: () =>
          Effect.sync(() => {
            saveCalls += 1;
          }),
      }),
    });
    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            yield* runProgramCycle(program, { fallbackMs: 5_000 });
          }),
          failingRead,
        ),
      ),
    );
    expect(topCalls).toBe(0);
    expect(saveCalls).toBe(0);

    // Close write failure must not spend capacity released by that close.
    const closedWriteAttempts: string[] = [];
    let closedId = "";
    const failingClose = makeTestLayer({
      adapter: makeAdapter({}),
      dlmmPro: {
        getPool: () => Effect.succeed(null),
        getTopPools: () =>
          Effect.succeed([
            observation({ priceNative: 1_400 }),
            observation({
              poolAddress: "DlmmProSecondPool111111111111111111111111",
              pairName: "SECOND/USDC",
              priceNative: 10,
            }),
          ]),
      },
      configOverrides: {
        watchlistPools: [],
        ...PAPER_CONFIG_OVERRIDES,
        dlmmProPaperPortfolioUsd: 100,
        dlmmProPaperEntrySizeUsd: 100,
        dlmmProPaperMaxOpenPositions: 1,
        dlmmProPaperTakeProfitPct: 0.02,
      },
      wrapDb: (base) => ({
        saveDlmmProPaperPositionIfResetGeneration: (position, generation) => {
          if (position.closedAt === null && position.positionId !== closedId) {
            closedWriteAttempts.push(position.positionId);
          }
          if (position.closedAt !== null) return Effect.fail(new Error("close write failed"));
          return base.saveDlmmProPaperPositionIfResetGeneration(position, generation);
        },
      }),
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DlmmProPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const now = Date.now();
            const seeded = makePaperPosition({
              positionId: "dlmm-pro-paper-close-fails",
              openedAt: now - 60_000,
              lastAccruedAt: now - 60_000,
            });
            closedId = seeded.positionId;
            yield* db.saveDlmmProPaperPosition(seeded);
            yield* runProgramCycle(program, { fallbackMs: 5_000, settleMs: 100 });
            return yield* db.getDlmmProPaperPositions();
          }),
          failingClose,
        ),
      ),
    );
    expect(closedWriteAttempts).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      positionId: "dlmm-pro-paper-close-fails",
      closedAt: null,
    });
  }, 30_000);

  it("aborts an in-flight refresh when the paper book is reset during observation fetch", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = mkdtempSync(path.join(tempRoot, "reset-race-"));
    const dbPath = path.join(dir, "paper.db");
    let deletedDuringRefresh = -1;
    const dlmmPro: DlmmProMarketApi = {
      getPool: () => Effect.succeed(null),
      getTopPools: () =>
        Effect.sync(() => {
          // Reset lands while the refresh is awaiting market observations.
          deletedDuringRefresh = resetDlmmProPaperBook(dbPath);
          return [observation({ priceNative: 1_500 })];
        }),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      dlmmPro,
      dbPath,
      configOverrides: { watchlistPools: [], ...PAPER_CONFIG_OVERRIDES },
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DlmmProPaperPositionRecord>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const now = Date.now();
            yield* db.saveDlmmProPaperPosition(
              makePaperPosition({
                positionId: "dlmm-pro-paper-stale-refresh",
                openedAt: now - 60_000,
                lastAccruedAt: now - 60_000,
              }),
            );
            yield* runProgramCycle(program, { fallbackMs: 5_000, settleMs: 100 });
            return yield* db.getDlmmProPaperPositions();
          }),
          layer,
        ),
      ),
    );
    expect(deletedDuringRefresh).toBe(1);
    expect(rows).toEqual([]);
  }, 20_000);
});

function runCli(args: ReadonlyArray<string>, extraEnv: Readonly<Record<string, string>> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  const observed = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: {
      ...env,
      NO_COLOR: "1",
      // Keep the human renderer deterministic on machines with a Blood binary on PATH.
      PRISM_BLOOD_BIN: path.join(tempRoot, "missing-prism-blood-kernels"),
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const result = {
    exitCode: observed.exitCode ?? -1,
    stdout: new TextDecoder().decode(observed.stdout),
    stderr: new TextDecoder().decode(observed.stderr),
  };
  cliCases.push({ args, ...result });
  return result;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };

function parseJsonValue(text: string): JsonValue {
  const parsed: JsonValue = JSON.parse(text);
  return parsed;
}

function jsonRecord(value: JsonValue | undefined, label: string): JsonRecord {
  if (
    value === null ||
    value === undefined ||
    Object.prototype.toString.call(value) !== "[object Object]"
  ) {
    throw new Error(`${label} must be a JSON object`);
  }
  // SAFETY: the runtime Object tag check above establishes a plain JSON record.
  return value as JsonRecord;
}

describe("prism dlmm-pro-paper CLI E2E (status|list|history|reset --json)", () => {
  it("reports seeded status/list/history, resets only the isolated book, and never creates a missing DB", async () => {
    const dbPath = path.join(tempRoot, "cli-seeded.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveDlmmProPaperPosition(
          makePaperPosition({
            positionId: "dlmm-pro-paper-open",
            currentValueUsd: 103,
            cumulativeFeesUsd: 1.5,
          }),
        );
        yield* db.saveDlmmProPaperPosition(
          makePaperPosition({
            positionId: "dlmm-pro-paper-closed-old",
            poolAddress: "DlmmProClosedOld1111111111111111111111111",
            pairName: "OLD/SOL",
            closedAt: FIXED_OBSERVED_AT - 3_600_000,
            closeReason: "stop-loss",
            realizedPnlUsd: -2.5,
          }),
        );
        yield* db.saveDlmmProPaperPosition(
          makePaperPosition({
            positionId: "dlmm-pro-paper-closed-new",
            poolAddress: "DlmmProClosedNew1111111111111111111111111",
            pairName: "NEW/SOL",
            closedAt: FIXED_OBSERVED_AT + 3_600_000,
            closeReason: "take-profit",
            realizedPnlUsd: 4.75,
          }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );

    const statusRun = runCli(["dlmm-pro-paper", "status", "--json"], {
      SQLITE_DB_PATH: dbPath,
    });
    expect(statusRun.exitCode, statusRun.stderr).toBe(0);
    const status = jsonRecord(parseJsonValue(statusRun.stdout), "status");
    expect(status.ok).toBe(true);
    expect(status.command).toBe("status");
    const summary = jsonRecord(status.summary, "summary");
    expect(summary).toMatchObject({
      openPositions: 1,
      closedPositions: 2,
      openDepositedUsd: 100,
      openValueUsd: 103,
      openFeesUsd: 1.5,
      openUnrealizedPnlUsd: 4.5,
      realizedPnlUsd: 2.25,
    });
    expect(status.positions).toHaveLength(3);

    const listRun = runCli(["dlmm-pro-paper", "list", "--json"], { SQLITE_DB_PATH: dbPath });
    expect(listRun.exitCode, listRun.stderr).toBe(0);
    const list = jsonRecord(parseJsonValue(listRun.stdout), "list");
    expect(list).toMatchObject({ ok: true, command: "list", count: 1 });
    const listPositions = list.positions;
    expect(Array.isArray(listPositions)).toBe(true);
    if (Array.isArray(listPositions)) {
      expect(jsonRecord(listPositions[0], "list row")).toMatchObject({
        positionId: "dlmm-pro-paper-open",
        venue: "meteora-dlmm-pro",
        closeReason: null,
      });
    }

    const historyRun = runCli(["dlmm-pro-paper", "history", "--json"], {
      SQLITE_DB_PATH: dbPath,
    });
    expect(historyRun.exitCode, historyRun.stderr).toBe(0);
    const history = jsonRecord(parseJsonValue(historyRun.stdout), "history");
    expect(history).toMatchObject({ ok: true, command: "history", count: 2 });
    const historyPositions = history.positions;
    if (Array.isArray(historyPositions)) {
      // Newest closed first; open row excluded.
      expect(historyPositions.map((row) => jsonRecord(row, "history row").positionId)).toEqual([
        "dlmm-pro-paper-closed-new",
        "dlmm-pro-paper-closed-old",
      ]);
    } else {
      expect.fail("history.positions must be an array");
    }

    const resetRun = runCli(["dlmm-pro-paper", "reset", "--json"], {
      SQLITE_DB_PATH: dbPath,
    });
    expect(resetRun.exitCode, resetRun.stderr).toBe(0);
    expect(jsonRecord(parseJsonValue(resetRun.stdout), "reset")).toEqual({
      ok: true,
      command: "reset",
      deleted: 3,
    });

    const afterReset = runCli(["dlmm-pro-paper", "status", "--json"], {
      SQLITE_DB_PATH: dbPath,
    });
    expect(afterReset.exitCode, afterReset.stderr).toBe(0);
    const emptyStatus = jsonRecord(parseJsonValue(afterReset.stdout), "status");
    expect(emptyStatus).toMatchObject({
      ok: true,
      command: "status",
      positions: [],
      summary: { openPositions: 0, closedPositions: 0 },
    });
    expect(readDlmmProPaperBookReadOnly(dbPath)).toEqual([]);

    const summaryHelper = summarizeDlmmProPaperBook([]);
    expect(summaryHelper.openPositions).toBe(0);

    const missingPath = path.join(tempRoot, "cli-missing.db");
    const missingRun = runCli(["dlmm-pro-paper", "status", "--json"], {
      SQLITE_DB_PATH: missingPath,
    });
    expect(missingRun.exitCode, missingRun.stderr).toBe(0);
    expect(jsonRecord(parseJsonValue(missingRun.stdout), "missing")).toMatchObject({
      ok: true,
      positions: [],
      summary: { openPositions: 0, closedPositions: 0 },
    });
    expect(existsSync(missingPath)).toBe(false);

    // reset on a missing DB also never creates it.
    const missingReset = runCli(["dlmm-pro-paper", "reset", "--json"], {
      SQLITE_DB_PATH: missingPath,
    });
    expect(missingReset.exitCode, missingReset.stderr).toBe(0);
    expect(jsonRecord(parseJsonValue(missingReset.stdout), "missing reset")).toEqual({
      ok: true,
      command: "reset",
      deleted: 0,
    });
    expect(existsSync(missingPath)).toBe(false);
  }, 60_000);

  it("prints a database error to stderr and exits nonzero for an invalid DB file", () => {
    const invalidPath = path.join(tempRoot, "invalid.db");
    writeFileSync(invalidPath, "this is not a sqlite database");
    const run = runCli(["dlmm-pro-paper", "status", "--json"], {
      SQLITE_DB_PATH: invalidPath,
    });
    expect(run.exitCode).not.toBe(0);
    expect(run.stderr.trim().length).toBeGreaterThan(0);
  }, 30_000);

  it("routes human status/list/history through Blood and fails honestly without it", async () => {
    const dbPath = path.join(tempRoot, "cli-human.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveDlmmProPaperPosition(
          makePaperPosition({
            positionId: "dlmm-pro-paper-open",
            currentValueUsd: 103,
            cumulativeFeesUsd: 1.5,
          }),
        );
        yield* db.saveDlmmProPaperPosition(
          makePaperPosition({
            positionId: "dlmm-pro-paper-closed",
            poolAddress: "DlmmProClosed1111111111111111111111111",
            pairName: "OLD/SOL",
            closedAt: FIXED_OBSERVED_AT - 3_600_000,
            closeReason: "stop-loss",
            realizedPnlUsd: -2.5,
          }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );

    for (const subcommand of ["status", "list", "history"] as const) {
      const missingRun = runCli(["dlmm-pro-paper", subcommand], { SQLITE_DB_PATH: dbPath });
      expect(missingRun.exitCode).toBe(1);
      expect(missingRun.stderr).toContain(
        `prism dlmm-pro-paper ${subcommand} requires the Blood renderer binary`,
      );
      expect(missingRun.stderr).toContain(`prism dlmm-pro-paper ${subcommand} --json`);
    }

    const dir = path.join(tempRoot, "cli-human-blood");
    mkdirSync(dir, { recursive: true });
    const log = path.join(dir, "subcommand.txt");
    const inputCopy = path.join(dir, "input.json");
    const framePath = path.join(dir, "frame.txt");
    writeFileSync(framePath, "BLOOD-FRAME\n");
    const binary = path.join(dir, "prism-blood-kernels");
    writeFileSync(
      binary,
      `#!/bin/sh\nprintf '%s' "$1" > '${log}'\ncp "$2" '${inputCopy}'\ncat '${framePath}' > "$3"\n`,
    );
    chmodSync(binary, 0o755);
    for (const [subcommand, kind] of [
      ["status", "summary"],
      ["list", "list"],
      ["history", "history"],
    ] as const) {
      const run = runCli(["dlmm-pro-paper", subcommand], {
        SQLITE_DB_PATH: dbPath,
        PRISM_BLOOD_BIN: binary,
      });
      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout).toBe("BLOOD-FRAME\n");
      expect(readFileSync(log, "utf8")).toBe("venue-paper");
      // SAFETY: the fake binary copied the CLI's venue-paper document to inputCopy.
      const document = JSON.parse(readFileSync(inputCopy, "utf8")) as {
        venue: string;
        kind: string;
        summary: {
          openPositions: number;
          closedPositions: number;
          openDepositedUsd: number;
          openValueUsd: number;
          openFeesUsd: number;
          openUnrealizedPnlUsd: number;
          realizedPnlUsd: number;
        } | null;
        positions: ReadonlyArray<{ positionId: string }>;
      };
      expect(document.venue).toBe("DLMM Pro");
      expect(document.kind).toBe(kind);
      expect(document.positions).toHaveLength(2);
      if (kind === "summary") {
        expect(document.summary).toMatchObject({
          openPositions: 1,
          closedPositions: 1,
          openDepositedUsd: 100,
          openValueUsd: 103,
          openFeesUsd: 1.5,
          openUnrealizedPnlUsd: 4.5,
          realizedPnlUsd: -2.5,
        });
      } else {
        expect(document.summary).toBeNull();
      }
    }
  }, 60_000);
});
