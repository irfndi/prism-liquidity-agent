import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import { resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { assessTaSignal } from "../engine/ta-signals.js";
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

const POOL = "SupportRangePool11111111111111111111111111111";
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

function mockGeckoDaily(bars: DailyBars | null): () => void {
  return mockFetch((url: string | URL | Request) => {
    const href = url instanceof URL ? url.href : url instanceof Request ? url.url : url;
    if (bars !== null && href.includes("/ohlcv/day")) {
      return Promise.resolve(
        new Response(JSON.stringify({ data: { attributes: { ohlcv_list: ohlcvRows(bars) } } }), {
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

interface CycleResult {
  readonly decisions: ReadonlyArray<DecisionRow>;
  readonly positions: ReadonlyArray<PositionRecord>;
  readonly supportRangeMetaByPosition: Readonly<Record<string, string | null>>;
}

function runCycle(opts: {
  readonly bars: DailyBars | null;
  readonly config?: Partial<AppConfig>;
  readonly seed?: (db: Effect.Success<typeof DbService>) => Effect.Effect<void, Error>;
  readonly poolOverrides?: Partial<ReturnType<typeof makePool>>;
}): Promise<CycleResult> {
  const restore = mockGeckoDaily(opts.bars);
  const layer = makeTestLayer({
    adapter: makeAdapter({ [POOL]: supportPool(opts.poolOverrides) }),
    datapi: supportDatapi(),
    configOverrides: { ...BASE_CONFIG, ...opts.config },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (opts.seed) yield* opts.seed(db);
    yield* runProgramCycle(program, { fallbackMs: 3_000 });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(200);
    const positions = yield* db.getAllPositions();
    const supportRangeMetaByPosition: Record<string, string | null> = {};
    for (const pos of positions) {
      supportRangeMetaByPosition[pos.positionId] = yield* db
        .getMetadata(supportRangeMetaKey(pos.positionId))
        .pipe(Effect.catch(() => Effect.succeed(null)));
    }
    return { decisions, positions, supportRangeMetaByPosition };
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<CycleResult, Error, never>>(Effect.provide(test, layer)),
  ).finally(() => {
    restore();
    resetGeckoOhlcvCache();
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
    expect(entered, JSON.stringify(decisions)).toBeDefined();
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
    expect(entered, JSON.stringify(decisions)).toBeDefined();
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
    expect(entered, JSON.stringify(decisions)).toBeDefined();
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
    expect(exit, JSON.stringify(decisions)).toBeDefined();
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
    expect(timeboxExit, JSON.stringify(timed.decisions)).toBeDefined();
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
    expect(entered, JSON.stringify(decisions)).toBeDefined();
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
});
