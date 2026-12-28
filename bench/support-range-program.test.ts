import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService, type DbApi } from "../engine/services.js";
import { resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import { assessTaSignal } from "../engine/ta-signals.js";
import { expectedEnterProfitUsd, rangeActiveShare } from "../engine/fee-capture.js";
import {
  buildSupportRangeEntryMeta,
  parseSupportRangeEntryMeta,
  resolveSupportRangePlan,
  selectNearestCredibleSupport,
  serializeSupportRangeEntryMeta,
  supportRangeMetaKey,
} from "../engine/support-range.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePosition,
  makePool,
  makeTestLayer,
  mockFetch,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

const POOL = "SupportRangePool11111111111111111111111111111";
const TOKEN_X = "So11111111111111111111111111111111111111112";
const TOKEN_Y = "SupportRangeQuoteMint111111111111111111111";
const ACTIVE_BIN = 5000;
const BIN_STEP = 200;
const POOL_PRICE = 190;

const BASE_CONFIG: Partial<AppConfig> = {
  watchlistPools: [POOL],
  paperTrading: true,
  paperPortfolioUsd: 300,
  maxOpenPositions: 3,
  maxPositionsPerPool: 1,
  maxPerPoolAllocationPct: 0.4,
  maxEntrySizeUsd: 100,
  maxEntrySizePct: 0.4,
  entrySizeFloorUsd: 10,
  minEntrySizeUsd: 10,
  maxRebalanceRangeBins: 200,
  volatilityAdaptiveRanges: false,
  entryRangeHalfWidthBins: 0,
  taGateEnabled: true,
  ilProtectionEnabled: false,
  jupiterTokenRiskEnabled: false,
  exitImpactEnabled: false,
};

interface DailyBars {
  readonly closes: ReadonlyArray<number>;
  readonly highs: ReadonlyArray<number>;
  readonly lows: ReadonlyArray<number>;
}

/** Daily series with a credible Fib support below price and no extreme peak. */
const SUPPORT_FOUND_BARS: DailyBars = (() => {
  const closes = Array.from({ length: 30 }, (_, i) => {
    if (i === 3) return 240;
    return i < 15 ? 100 + i * 3 : 145 + (i - 15) * 3;
  });
  const highs = closes.map((c, i) => (i === 3 ? 252 : c + 2));
  const lows = closes.map((c, i) => (i === 3 ? 230 : i === 0 ? 98 : c - 2));
  return { closes, highs, lows };
})();

/** Existing extended-top fixture (%B ≥ 1 + Supertrend down). */
const EXTENDED_TOP_BARS: DailyBars = (() => {
  const closes = Array.from({ length: 40 }, (_, i) => 200 - 2.5 * i);
  closes.push(185);
  const highs = closes.map((c) => c + 30);
  const lows = closes.map((c) => c - 2);
  highs[40] = 215;
  lows[40] = 183;
  return { closes, highs, lows };
})();

function ohlcvRows(bars: DailyBars): ReadonlyArray<ReadonlyArray<number>> {
  const baseTs = 1_800_000_000;
  const ascending = bars.closes.map((close, i) => {
    const open = i === 0 ? close : bars.closes[i - 1]!;
    return [baseTs + i * 86_400, open, bars.highs[i]!, bars.lows[i]!, close, 1_000];
  });
  return [...ascending].reverse();
}

interface MockMeta {
  readonly base: string;
  readonly quote: string;
}

interface MockOhlcvResponse {
  readonly data: {
    readonly attributes: {
      readonly ohlcv_list: ReadonlyArray<ReadonlyArray<number>>;
    };
  };
  readonly meta?: {
    readonly base: { readonly address: string };
    readonly quote: { readonly address: string };
  };
}

function mockOhlcvBody(bars: DailyBars, meta: MockMeta | null): MockOhlcvResponse {
  const data = { attributes: { ohlcv_list: ohlcvRows(bars) } };
  if (meta === null) return { data };
  return {
    data,
    meta: { base: { address: meta.base }, quote: { address: meta.quote } },
  };
}

function mockGeckoDaily(
  bars: DailyBars | null,
  meta: MockMeta | null = { base: TOKEN_X, quote: TOKEN_Y },
): () => void {
  return mockFetch((url: string | URL | Request) => {
    const href = url instanceof URL ? url.href : url instanceof Request ? url.url : url;
    if (bars !== null && href.includes("/ohlcv/day")) {
      return Promise.resolve(
        new Response(JSON.stringify(mockOhlcvBody(bars, meta)), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  });
}

function supportPool(overrides: Partial<ReturnType<typeof makePool>> = {}) {
  return makePool({
    address: POOL,
    tokenX: TOKEN_X,
    tokenY: TOKEN_Y,
    binStep: BIN_STEP,
    activeBinId: ACTIVE_BIN,
    currentPrice: POOL_PRICE,
    tvlUsd: 200_000,
    volume24hUsd: 800_000,
    fees24hUsd: 15_000,
    ...overrides,
  });
}

function supportDatapi() {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === POOL
          ? makeDatapiStats({
              address: POOL,
              tvlUsd: 200_000,
              volume24hUsd: 800_000,
              fees24hUsd: 15_000,
              tokenXPriceUsd: POOL_PRICE,
              tokenYPriceUsd: 1,
            })
          : null,
      ),
  };
}

interface PositionEventRow {
  readonly id: string;
  readonly event: string;
  readonly price: number | null;
  readonly metadata: string | null;
  readonly positionId: string | null;
  readonly valueUsd: number | null;
}

interface CycleResult {
  readonly decisions: ReadonlyArray<DecisionRow>;
  readonly positions: ReadonlyArray<PositionRecord>;
  readonly closedPositions: ReadonlyArray<PositionRecord>;
  readonly supportRangeMetaByPosition: Readonly<Record<string, string | null>>;
  readonly positionEvents: ReadonlyArray<PositionEventRow>;
}

function runCycle(opts: {
  readonly bars: DailyBars | null;
  readonly meta?: MockMeta | null;
  readonly config?: Partial<AppConfig>;
  readonly seed?: (db: Effect.Success<typeof DbService>) => Effect.Effect<void, Error>;
  readonly poolOverrides?: Partial<ReturnType<typeof makePool>>;
  readonly adapter?: ReturnType<typeof makeAdapter>;
  readonly wrapDb?: (base: DbApi) => Partial<DbApi>;
}): Promise<CycleResult> {
  const restore = mockGeckoDaily(opts.bars, opts.meta === undefined ? undefined : opts.meta);
  const layer = makeTestLayer({
    adapter: opts.adapter ?? makeAdapter({ [POOL]: supportPool(opts.poolOverrides) }),
    datapi: supportDatapi(),
    configOverrides: { ...BASE_CONFIG, ...opts.config },
    ...(opts.wrapDb !== undefined ? { wrapDb: opts.wrapDb } : undefined),
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (opts.seed) yield* opts.seed(db);
    yield* runProgramCycle(program, { fallbackMs: 3_000 });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(200);
    const positions = yield* db.getAllPositions();
    const closedPositions = yield* db.getClosedPositions();
    const supportRangeMetaByPosition: Record<string, string | null> = {};
    for (const pos of positions) {
      supportRangeMetaByPosition[pos.positionId] = yield* db
        .getMetadata(supportRangeMetaKey(pos.positionId))
        .pipe(Effect.catch(() => Effect.succeed(null)));
    }
    const positionEvents = yield* db.getPositionEvents(POOL, 50);
    return {
      decisions,
      positions,
      closedPositions,
      supportRangeMetaByPosition,
      positionEvents,
    };
  });
  setGeckoRequestIntervalMsForTest(0);
  return Effect.runPromise(
    asOwner<Effect.Effect<CycleResult, Error, never>>(Effect.provide(test, layer)),
  ).finally(() => {
    restore();
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(2_100);
  });
}

function updatedMetaForSupport() {
  const signal = assessTaSignal({
    closes: SUPPORT_FOUND_BARS.closes,
    highs: SUPPORT_FOUND_BARS.highs,
    lows: SUPPORT_FOUND_BARS.lows,
    ath: Math.max(...SUPPORT_FOUND_BARS.highs),
    athKnown: true,
  });
  const support = selectNearestCredibleSupport({
    currentPrice: POOL_PRICE,
    dailySignal: signal,
  });
  const plan = resolveSupportRangePlan({
    activeBinId: ACTIVE_BIN,
    binStep: BIN_STEP,
    currentPrice: POOL_PRICE,
    support,
    taSignal: signal,
    config: {
      defaultLowerPct: 0.5,
      extendedLowerPct: 0.7,
      upperPct: 0.05,
      athExtremeProximity: 0.95,
      maxWidthBins: 70,
    },
  });
  if (plan === null) throw new Error("expected support-found plan");
  return { signal, support, plan };
}

let sharedSupportPlan: ReturnType<typeof updatedMetaForSupport>["plan"] | null = null;
function supportExpectedPlan() {
  if (sharedSupportPlan === null) sharedSupportPlan = updatedMetaForSupport().plan;
  return sharedSupportPlan;
}

describe("support-range program E2E (paper cycle config gating)", () => {
  it("negative control: disabled flag leaves the standard symmetric range and no support metadata", async () => {
    resetGeckoOhlcvCache();
    const { decisions, positions } = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      config: { supportRangeEnabled: false },
    });
    const entered = decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(entered, stringifySafe(decisions)).toBeDefined();
    expect(entered!.reasoning).not.toContain("[support-range:");
    expect(positions).toHaveLength(1);
    const pos = positions[0]!;
    // default symmetric baseline for binStep 200 is 15 bins each side.
    expect(pos.lowerBinId).toBe(ACTIVE_BIN - 15);
    expect(pos.upperBinId).toBe(ACTIVE_BIN + 15);
  });

  it("unknown TA/history fails closed to the configured -50% default (never guesses support)", async () => {
    resetGeckoOhlcvCache();
    const { decisions, positions } = await runCycle({
      bars: null,
      config: { supportRangeEnabled: true },
    });
    const entered = decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(entered, stringifySafe(decisions)).toBeDefined();
    expect(entered!.reasoning).toContain("[support-range:default");
    expect(positions).toHaveLength(1);
    const pos = positions[0]!;
    const expected = resolveSupportRangePlan({
      activeBinId: ACTIVE_BIN,
      binStep: BIN_STEP,
      currentPrice: POOL_PRICE,
      support: null,
      taSignal: null,
      config: {
        defaultLowerPct: 0.5,
        extendedLowerPct: 0.7,
        upperPct: 0.05,
        athExtremeProximity: 0.95,
        maxWidthBins: 70,
      },
    });
    expect(expected).not.toBeNull();
    expect(pos.lowerBinId).toBe(expected!.lowerBinId);
    expect(pos.upperBinId).toBe(expected!.upperBinId);
    expect(pos.lowerBinId).toBeLessThanOrEqual(ACTIVE_BIN - 2);
    expect(pos.upperBinId).toBeGreaterThanOrEqual(ACTIVE_BIN + 2);
    // 50:50 quote/base USD target on paper entry ($100 ticket -> $50/$50).
    expect(pos.entryAmountXUsd).toBe(50);
    expect(pos.entryAmountYUsd).toBe(50);
    expect(pos.entryAmountXUsd! + pos.entryAmountYUsd!).toBe(100);
  });

  it("credible support anchors the lower band and persists support-range metadata", async () => {
    resetGeckoOhlcvCache();
    const expected = supportExpectedPlan();
    const { decisions, positions, supportRangeMetaByPosition } = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      config: { supportRangeEnabled: true },
    });
    const entered = decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(entered, stringifySafe(decisions)).toBeDefined();
    expect(entered!.reasoning).toContain("[support-range:support");
    expect(positions).toHaveLength(1);
    const pos = positions[0]!;
    expect(pos.lowerBinId).toBe(expected.lowerBinId);
    expect(pos.upperBinId).toBe(expected.upperBinId);
    expect(pos.entryAmountXUsd).toBe(50);
    expect(pos.entryAmountYUsd).toBe(50);
    const metaRaw = supportRangeMetaByPosition[pos.positionId] ?? null;
    expect(metaRaw).not.toBeNull();
    const meta = parseSupportRangeEntryMeta(metaRaw);
    expect(meta).not.toBeNull();
    expect(meta!.supportLevel).toBe(expected.supportLevel);
    expect(meta!.supportSource).toBe(expected.supportSource);
    expect(meta!.reason).toBe("support");
    expect(meta!.allocation).toEqual({ basePct: 0.5, quotePct: 0.5 });
  });

  it("persists support-range metadata and reaches support-invalidation EXIT", async () => {
    resetGeckoOhlcvCache();
    const expected = supportExpectedPlan();
    const entryMeta = buildSupportRangeEntryMeta(expected, POOL_PRICE, 1_000);
    const seeded = makePosition({
      positionId: "paper-support-range-invalidation",
      poolAddress: POOL,
      depositedUsd: 100,
      currentValueUsd: 100,
      lowerBinId: expected.lowerBinId,
      upperBinId: expected.upperBinId,
      entryPriceUsd: 100,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
      timestamp: Date.now() - 60_000,
      activeBinId: ACTIVE_BIN,
    });
    const { decisions } = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      poolOverrides: { currentPrice: 150 }, // below 175 × 0.92 = 161
      config: {
        supportRangeEnabled: true,
        supportRangeInvalidationStopPct: 0.08,
        maxPositionLossPct: 0,
        trailingStopPct: 0.99,
      },
      seed: (db) =>
        Effect.gen(function* () {
          yield* db.savePosition(seeded);
          yield* db.setMetadata(
            supportRangeMetaKey(seeded.positionId),
            serializeSupportRangeEntryMeta(entryMeta),
          );
        }),
    });
    const exit = decisions.find((d) => d.poolAddress === POOL && d.action === "EXIT" && d.executed);
    expect(exit, stringifySafe(decisions)).toBeDefined();
    expect(exit!.reasoning).toContain("[support-range-invalidation]");
  });

  it("emits the paper timebox exit at max hold and stays quiet when disabled", async () => {
    resetGeckoOhlcvCache();
    const expected = supportExpectedPlan();
    const entryMeta = buildSupportRangeEntryMeta(expected, POOL_PRICE, 1_000);
    const seeded = makePosition({
      positionId: "paper-support-range-timebox",
      poolAddress: POOL,
      depositedUsd: 100,
      currentValueUsd: 100,
      lowerBinId: expected.lowerBinId,
      upperBinId: expected.upperBinId,
      entryPriceUsd: 190,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
      timestamp: Date.now() - 2 * 3_600_000,
      activeBinId: ACTIVE_BIN,
    });
    const timed = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      config: {
        supportRangeEnabled: true,
        supportRangeMaxHoldMs: 3_600_000,
        maxPositionLossPct: 0,
        trailingStopPct: 0.99,
      },
      seed: (db) =>
        Effect.gen(function* () {
          yield* db.savePosition(seeded);
          yield* db.setMetadata(
            supportRangeMetaKey(seeded.positionId),
            serializeSupportRangeEntryMeta(entryMeta),
          );
        }),
    });
    const timeboxExit = timed.decisions.find(
      (d) => d.poolAddress === POOL && d.action === "EXIT" && d.executed,
    );
    expect(timeboxExit, stringifySafe(timed.decisions)).toBeDefined();
    expect(timeboxExit!.reasoning).toContain("[support-range-timebox]");

    resetGeckoOhlcvCache();
    const disabled = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      config: {
        supportRangeEnabled: false,
        supportRangeMaxHoldMs: 3_600_000,
        maxPositionLossPct: 0,
        trailingStopPct: 0.99,
      },
      seed: (db) =>
        Effect.gen(function* () {
          yield* db.savePosition(seeded);
          yield* db.setMetadata(
            supportRangeMetaKey(seeded.positionId),
            serializeSupportRangeEntryMeta(entryMeta),
          );
        }),
    });
    expect(
      disabled.decisions.some(
        (d) => d.poolAddress === POOL && d.reasoning.includes("[support-range"),
      ),
    ).toBe(false);
  });

  it("keeps the age-based timebox active during a pool-read outage", async () => {
    resetGeckoOhlcvCache();
    const expected = supportExpectedPlan();
    const entryMeta = buildSupportRangeEntryMeta(expected, POOL_PRICE, 1_000);
    const seeded = makePosition({
      positionId: "paper-support-range-timebox-outage",
      poolAddress: POOL,
      depositedUsd: 100,
      currentValueUsd: 100,
      lowerBinId: expected.lowerBinId,
      upperBinId: expected.upperBinId,
      entryPriceUsd: 190,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
      timestamp: Date.now() - 2 * 3_600_000,
      activeBinId: ACTIVE_BIN,
    });
    let latestSnapshotCalls = 0;
    const out = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      adapter: makeAdapter(
        {},
        {
          // Every live pool read fails: the degraded context may only fall
          // back to the cached snapshot below.
          getPoolState: () => Effect.fail(new Error("rpc down")),
        },
      ),
      wrapDb: (base) => ({
        getLatestLightSnapshot: (poolAddress: string) => {
          latestSnapshotCalls += 1;
          return base.getLatestLightSnapshot!(poolAddress);
        },
      }),
      config: {
        supportRangeEnabled: true,
        supportRangeMaxHoldMs: 3_600_000,
        maxPositionLossPct: 0,
        trailingStopPct: 0.99,
      },
      seed: (db) =>
        Effect.gen(function* () {
          yield* db.saveSnapshot({
            poolAddress: POOL,
            timestamp: Date.now() - 60_000,
            activeBinId: ACTIVE_BIN,
            tvlUsd: 200_000,
            volume24hUsd: 800_000,
            fees24hUsd: 15_000,
            apr: 30,
            // A cached crash print: if the stale price voted, support
            // invalidation would fire. It must not.
            currentPrice: 1,
            binStep: BIN_STEP,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: ACTIVE_BIN },
            statsSource: "datapi",
          });
          yield* db.savePosition(seeded);
          yield* db.setMetadata(
            supportRangeMetaKey(seeded.positionId),
            serializeSupportRangeEntryMeta(entryMeta),
          );
        }),
    });
    const exits = out.decisions.filter(
      (decision) => decision.poolAddress === POOL && decision.action === "EXIT",
    );
    expect(exits.length, stringifySafe(out.decisions)).toBeGreaterThan(0);
    expect(exits.some((decision) => decision.reasoning.includes("[support-range-timebox]"))).toBe(
      true,
    );
    expect(
      exits.some((decision) => decision.reasoning.includes("[support-range-invalidation]")),
    ).toBe(false);
    // The degraded fallback reads ONE latest scalar snapshot row, not the
    // pool's full history.
    expect(latestSnapshotCalls).toBeGreaterThan(0);

    // The stale mark must not settle the paper close: the timebox settles at
    // cost basis, records no cached price, and cannot book the crash print's
    // fake loss.
    const exitEvent = out.positionEvents.find(
      (event) => event.event === "EXIT" && event.positionId === seeded.positionId,
    );
    expect(exitEvent, JSON.stringify(out.positionEvents)).toBeDefined();
    expect(exitEvent!.price).toBeNull();
    expect(exitEvent!.valueUsd).toBe(100);
    // SAFETY: the EXIT event is written by executePaperExit with this metadata
    // shape; fields are read optionally so a missing key fails the assertion.
    const exitMeta = JSON.parse(exitEvent!.metadata ?? "{}") as {
      markInvalid?: boolean;
      settlementMarkSource?: string;
      realizedPnlUsd?: number;
    };
    expect(exitMeta.markInvalid).toBe(true);
    expect(exitMeta.settlementMarkSource).toBe("cost-basis");
    // No guessed market move: only modeled costs may reduce the close.
    expect(exitMeta.realizedPnlUsd ?? 0).toBeGreaterThan(-10);
    // The closed ledger row must carry the same cost-basis settlement mark,
    // not the cached crash print the earlier refresh persisted.
    const closed = out.closedPositions.find(
      (position) => position.positionId === seeded.positionId,
    );
    expect(closed, JSON.stringify(out.closedPositions)).toBeDefined();
    expect(closed!.currentValueUsd).toBe(100);
  });

  it.each([0, Number.NaN])(
    "emits the age-based paper timebox at cost basis when the mark is %s",
    async (currentPrice) => {
      resetGeckoOhlcvCache();
      const expected = supportExpectedPlan();
      const entryMeta = buildSupportRangeEntryMeta(expected, POOL_PRICE, 1_000);
      const positionId = `paper-support-range-timebox-invalid-${String(currentPrice)}`;
      const seeded = makePosition({
        positionId,
        poolAddress: POOL,
        depositedUsd: 100,
        currentValueUsd: 100,
        lowerBinId: expected.lowerBinId,
        upperBinId: expected.upperBinId,
        entryPriceUsd: 190,
        entryAmountXUsd: 50,
        entryAmountYUsd: 50,
        timestamp: Date.now() - 2 * 3_600_000,
        activeBinId: ACTIVE_BIN,
      });
      const result = await runCycle({
        bars: SUPPORT_FOUND_BARS,
        poolOverrides: { currentPrice },
        config: {
          supportRangeEnabled: true,
          supportRangeMaxHoldMs: 3_600_000,
          maxPositionLossPct: 0,
          trailingStopPct: 0.99,
        },
        seed: (db) =>
          Effect.gen(function* () {
            yield* db.savePosition(seeded);
            yield* db.setMetadata(
              supportRangeMetaKey(seeded.positionId),
              serializeSupportRangeEntryMeta(entryMeta),
            );
          }),
      });
      const exit = result.decisions.find(
        (d) => d.poolAddress === POOL && d.action === "EXIT" && d.executed,
      );
      expect(exit, stringifySafe(result.decisions)).toBeDefined();
      expect(exit!.reasoning).toContain("[support-range-timebox]");
      const exitEvents = result.positionEvents.filter(
        (e) => e.event === "EXIT" && e.positionId === positionId,
      );
      expect(exitEvents).toHaveLength(1);
      // Invalid mark never fabricates a settlement price or books a phantom
      // market move: price is NULL, value settles at cost basis (deposited).
      expect(exitEvents[0]!.price).toBeNull();
      expect(exitEvents[0]!.valueUsd).toBe(100);
      const metadata = JSON.parse(exitEvents[0]!.metadata ?? "{}");
      expect(metadata.markInvalid).toBe(true);
      expect(metadata.settlementMarkSource).toBe("cost-basis");
    },
  );

  it("keeps the TA ENTER safety gate intact for an extended top", async () => {
    resetGeckoOhlcvCache();
    const { decisions, positions } = await runCycle({
      bars: EXTENDED_TOP_BARS,
      config: { supportRangeEnabled: true, taGateEnabled: true },
    });
    expect(positions).toHaveLength(0);
    expect(
      decisions.some(
        (d) =>
          d.poolAddress === POOL &&
          d.action === "ENTER" &&
          !d.executed &&
          d.reasoning.includes("[ta-gate]"),
      ),
    ).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  });

  it("widens to the extended -70% band on an extreme peak when the TA gate is off", async () => {
    resetGeckoOhlcvCache();
    const { decisions, positions } = await runCycle({
      bars: EXTENDED_TOP_BARS,
      config: { supportRangeEnabled: true, taGateEnabled: false },
    });
    const entered = decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(entered, stringifySafe(decisions)).toBeDefined();
    expect(entered!.reasoning).toContain("[support-range:extended-peak");
    expect(entered!.reasoning).toContain("lower=-");
    expect(positions).toHaveLength(1);
    const pos = positions[0]!;
    const signal = assessTaSignal({
      closes: EXTENDED_TOP_BARS.closes,
      highs: EXTENDED_TOP_BARS.highs,
      lows: EXTENDED_TOP_BARS.lows,
      ath: Math.max(...EXTENDED_TOP_BARS.highs),
      athKnown: true,
    });
    const support = selectNearestCredibleSupport({
      currentPrice: POOL_PRICE,
      dailySignal: signal,
    });
    const expected = resolveSupportRangePlan({
      activeBinId: ACTIVE_BIN,
      binStep: BIN_STEP,
      currentPrice: POOL_PRICE,
      support,
      taSignal: signal,
      config: {
        defaultLowerPct: 0.5,
        extendedLowerPct: 0.7,
        upperPct: 0.05,
        athExtremeProximity: 0.95,
        maxWidthBins: 70,
      },
    });
    expect(expected).not.toBeNull();
    expect(expected!.reason).toBe("extended-peak");
    expect(expected!.targetLowerPct).toBe(0.7);
    expect(pos.lowerBinId).toBe(expected!.lowerBinId);
    expect(pos.upperBinId).toBe(expected!.upperBinId);
    expect(expected!.lowerBinId).toBeLessThan(ACTIVE_BIN - 50);
    expect(pos.lowerBinId - pos.upperBinId).toBeLessThan(-50);
  });

  it("negative control: malformed persisted support metadata never fires a support-range exit", async () => {
    resetGeckoOhlcvCache();
    expect(parseSupportRangeEntryMeta("not-json")).toBeNull();
    const seeded = makePosition({
      positionId: "paper-support-range-bad-meta",
      poolAddress: POOL,
      depositedUsd: 100,
      currentValueUsd: 100,
      lowerBinId: 4990,
      upperBinId: 5010,
      entryPriceUsd: 190,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
      timestamp: Date.now() - 60_000,
      activeBinId: ACTIVE_BIN,
    });
    const { decisions } = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      poolOverrides: { currentPrice: 100 },
      config: {
        supportRangeEnabled: true,
        supportRangeInvalidationStopPct: 0.08,
        maxPositionLossPct: 0,
        trailingStopPct: 0.99,
      },
      seed: (db) =>
        Effect.gen(function* () {
          yield* db.savePosition(seeded);
          yield* db.setMetadata(supportRangeMetaKey(seeded.positionId), "{not-valid-json");
        }),
    });
    expect(
      decisions.some((d) => d.poolAddress === POOL && d.reasoning.includes("[support-range")),
    ).toBe(false);
  });

  it("aborts paper ENTER when support-range metadata persistence fails (metadata-first durability)", async () => {
    resetGeckoOhlcvCache();
    const { decisions, positions } = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      config: { supportRangeEnabled: true },
      wrapDb: (base) => ({
        setMetadata: (key, value) =>
          key.startsWith("support_range:")
            ? Effect.fail(new Error("simulated metadata write failure"))
            : base.setMetadata(key, value),
      }),
    });
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(positions).toHaveLength(0);
  });

  it("treats mismatched OHLCV base/quote mints as unknown support (fail-closed default)", async () => {
    resetGeckoOhlcvCache();
    const { decisions, positions } = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      meta: { base: TOKEN_Y, quote: "OtherMint111111111111111111111111111111111" },
      config: { supportRangeEnabled: true },
    });
    const entered = decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(entered, stringifySafe(decisions)).toBeDefined();
    expect(entered!.reasoning).toContain("[support-range:default");
    expect(positions).toHaveLength(1);
    const expectedDefault = resolveSupportRangePlan({
      activeBinId: ACTIVE_BIN,
      binStep: BIN_STEP,
      currentPrice: POOL_PRICE,
      support: null,
      taSignal: null,
      config: {
        defaultLowerPct: 0.5,
        extendedLowerPct: 0.7,
        upperPct: 0.05,
        athExtremeProximity: 0.95,
        maxWidthBins: 70,
      },
    });
    expect(expectedDefault).not.toBeNull();
    expect(positions[0]!.lowerBinId).toBe(expectedDefault!.lowerBinId);
    expect(positions[0]!.upperBinId).toBe(expectedDefault!.upperBinId);
  });

  it("prices expected-profit on the support-range geometry, keeping symmetric fallback when plan is null", async () => {
    resetGeckoOhlcvCache();
    const testBinStep = 20;
    const supportPlan = resolveSupportRangePlan({
      activeBinId: ACTIVE_BIN,
      binStep: testBinStep,
      currentPrice: POOL_PRICE,
      support: null,
      taSignal: null,
      config: {
        defaultLowerPct: 0.5,
        extendedLowerPct: 0.7,
        upperPct: 0.05,
        athExtremeProximity: 0.95,
        maxWidthBins: 70,
      },
    });
    expect(supportPlan).not.toBeNull();
    expect(supportPlan!.widthClamped).toBe(true);
    // Measured active-bin depth so the geometry test is not saturated by the
    // capped-concentration fallback: active bin $100, every other bin $1,000.
    const activeBinUsd = 100;
    const otherBinUsd = 1_000;
    const depthLower = ACTIVE_BIN - 50;
    const depthUpper = ACTIVE_BIN + 50;
    const depthBins = {
      lowerBinId: depthLower,
      upperBinId: depthUpper,
      bins: Array.from({ length: depthUpper - depthLower + 1 }, (_, i) => {
        const binId = depthLower + i;
        const usd = binId === ACTIVE_BIN ? activeBinUsd : otherBinUsd;
        return {
          binId,
          price: POOL_PRICE,
          reserveX: BigInt(Math.round((usd / POOL_PRICE) * 1e9)),
          reserveY: 0n,
          liquiditySupply: 1_000_000_000n,
        };
      }),
      activeBinId: ACTIVE_BIN,
      binStep: testBinStep,
      reservesKnown: true,
    };
    const valuedBins = depthBins.bins.map((b) => ({
      binId: b.binId,
      usd: b.binId === ACTIVE_BIN ? activeBinUsd : otherBinUsd,
    }));
    const depthAdapter = makeAdapter(
      {
        [POOL]: supportPool({
          binStep: testBinStep,
          tokenXPriceUsd: POOL_PRICE,
          tokenYPriceUsd: 1,
        }),
      },
      { getBinArray: () => Effect.succeed(depthBins) },
    );
    const profitParams = {
      dailyFeesUsd: 15_000,
      positionSizeUsd: 100,
      poolTvlUsd: 200_000,
      binStep: testBinStep,
      volatilityStddev: 0,
      holdingDays: 1,
      swapCostPct: undefined,
      harvestCostUsd: undefined,
      conversionCostPct: undefined,
      txCostUsd: undefined,
      timeInRangePct: 0.65,
    };
    const symmetricShare = rangeActiveShare({
      positionSizeUsd: profitParams.positionSizeUsd,
      poolTvlUsd: profitParams.poolTvlUsd,
      binStep: testBinStep,
      activeBinId: ACTIVE_BIN,
      lowerBinId: ACTIVE_BIN - 20,
      upperBinId: ACTIVE_BIN + 20,
      valuedBins,
    });
    const supportShare = rangeActiveShare({
      positionSizeUsd: profitParams.positionSizeUsd,
      poolTvlUsd: profitParams.poolTvlUsd,
      binStep: testBinStep,
      activeBinId: ACTIVE_BIN,
      lowerBinId: supportPlan!.lowerBinId,
      upperBinId: supportPlan!.upperBinId,
      valuedBins,
    });
    expect(symmetricShare).toBeGreaterThan(supportShare);
    const symmetricExpected = expectedEnterProfitUsd({
      ...profitParams,
      rangeHalfWidthBins: 20, // binStep tier baseline for 20
      activeBinShare: symmetricShare,
    });
    const supportRangeExpected = expectedEnterProfitUsd({
      ...profitParams,
      rangeHalfWidthBins: (supportPlan!.upperBinId - supportPlan!.lowerBinId) / 2,
      activeBinShare: supportShare,
    });
    expect(symmetricExpected).not.toBeNull();
    expect(supportRangeExpected).not.toBeNull();
    expect(symmetricExpected!).toBeGreaterThan(supportRangeExpected!);
    const threshold = (symmetricExpected! + supportRangeExpected!) / 2;

    const blocked = await runCycle({
      bars: null,
      adapter: depthAdapter,
      config: {
        supportRangeEnabled: true,
        expectedProfitMinNetUsd: threshold,
      },
    });
    expect(blocked.positions).toHaveLength(0);
    expect(
      blocked.decisions.some(
        (d) =>
          d.poolAddress === POOL &&
          d.action === "ENTER" &&
          !d.executed &&
          d.reasoning.includes("[expected-profit]"),
      ),
    ).toBe(true);
    expect(blocked.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);

    resetGeckoOhlcvCache();
    const symmetricControl = await runCycle({
      bars: null,
      adapter: depthAdapter,
      config: {
        supportRangeEnabled: false,
        expectedProfitMinNetUsd: threshold,
      },
    });
    expect(
      symmetricControl.decisions.some((d) => d.action === "ENTER" && d.executed),
      stringifySafe(symmetricControl.decisions),
    ).toBe(true);
    expect(symmetricControl.positions).toHaveLength(1);
    expect(symmetricControl.positions[0]!.lowerBinId).toBe(ACTIVE_BIN - 20);
    expect(symmetricControl.positions[0]!.upperBinId).toBe(ACTIVE_BIN + 20);
  });

  it("re-evaluates expected-profit after the planned-range depth cap shrinks the normal-lane ticket", async () => {
    resetGeckoOhlcvCache();
    const plan = supportExpectedPlan();
    const symLower = ACTIVE_BIN - 15;
    const symUpper = ACTIVE_BIN + 15;
    const lower = Math.min(plan.lowerBinId, symLower) - 2;
    const upper = Math.max(plan.upperBinId, symUpper) + 2;
    // Support band 4995..5003 holds $85.50 -> 15% cap $12.825 (above the $10
    // floor); the symmetric-only bins hold $4,180 so normal sizing proposes
    // the full $100 ticket. With measured active-bin depth the capped ticket
    // captures a much smaller share than the full ticket; set the profit floor
    // between their modeled expectations so the cap re-evaluation is isolated.
    const depthBins = {
      lowerBinId: lower,
      upperBinId: upper,
      bins: Array.from({ length: upper - lower + 1 }, (_, i) => {
        const binId = lower + i;
        const inSupport = binId >= plan.lowerBinId && binId <= plan.upperBinId;
        const inSymmetric = binId >= symLower && binId <= symUpper;
        return {
          binId,
          price: POOL_PRICE,
          reserveX: inSupport ? 50_000_000n : inSymmetric ? 1_000_000_000n : 0n,
          reserveY: 0n,
          liquiditySupply: 1_000_000_000n,
        };
      }),
      activeBinId: ACTIVE_BIN,
      binStep: BIN_STEP,
      reservesKnown: true,
    };
    const valuedBins = depthBins.bins.map((b) => ({
      binId: b.binId,
      usd: (Number(b.reserveX) / 1e9) * POOL_PRICE,
    }));
    const supportBandDepthUsd = valuedBins
      .filter((b) => b.binId >= plan.lowerBinId && b.binId <= plan.upperBinId)
      .reduce((sum, b) => sum + b.usd, 0);
    const cappedTicketUsd = Math.min(100, 0.15 * supportBandDepthUsd);
    const profitFor = (sizeUsd: number) =>
      expectedEnterProfitUsd({
        dailyFeesUsd: 15_000,
        positionSizeUsd: sizeUsd,
        poolTvlUsd: 200_000,
        rangeHalfWidthBins: (plan.upperBinId - plan.lowerBinId) / 2,
        binStep: BIN_STEP,
        volatilityStddev: 0,
        holdingDays: 1,
        swapCostPct: undefined,
        harvestCostUsd: undefined,
        conversionCostPct: undefined,
        txCostUsd: undefined,
        timeInRangePct: 0.65,
        activeBinShare: rangeActiveShare({
          positionSizeUsd: sizeUsd,
          poolTvlUsd: 200_000,
          binStep: BIN_STEP,
          activeBinId: ACTIVE_BIN,
          lowerBinId: plan.lowerBinId,
          upperBinId: plan.upperBinId,
          valuedBins,
        }),
      });
    const uncappedExpected = profitFor(100);
    const cappedExpected = profitFor(cappedTicketUsd);
    expect(uncappedExpected).not.toBeNull();
    expect(cappedExpected).not.toBeNull();
    expect(uncappedExpected!).toBeGreaterThan(cappedExpected!);
    const profitFloorUsd = (uncappedExpected! + cappedExpected!) / 2;
    const depthAdapter = makeAdapter(
      { [POOL]: supportPool({ tokenXPriceUsd: POOL_PRICE, tokenYPriceUsd: 1 }) },
      { getBinArray: () => Effect.succeed(depthBins) },
    );

    const uncapped = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      adapter: depthAdapter,
      config: {
        supportRangeEnabled: true,
        expectedProfitMinNetUsd: profitFloorUsd,
        entrySizeActiveBinDepthFraction: 0,
      },
    });
    const uncappedEnter = uncapped.decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(uncappedEnter, stringifySafe(uncapped.decisions)).toBeDefined();
    expect(uncapped.positions[0]!.depositedUsd).toBe(100);

    resetGeckoOhlcvCache();
    const capped = await runCycle({
      bars: SUPPORT_FOUND_BARS,
      adapter: depthAdapter,
      config: {
        supportRangeEnabled: true,
        expectedProfitMinNetUsd: profitFloorUsd,
        entrySizeActiveBinDepthFraction: 0.15,
      },
    });
    expect(capped.positions).toHaveLength(0);
    expect(
      capped.decisions.some((d) => d.poolAddress === POOL && d.reasoning?.includes("[min-ticket]")),
    ).toBe(false);
    expect(
      capped.decisions.some(
        (d) =>
          d.poolAddress === POOL &&
          d.action === "ENTER" &&
          !d.executed &&
          d.reasoning.includes("[expected-profit]"),
      ),
      stringifySafe(capped.decisions),
    ).toBe(true);
    expect(capped.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  });
});
