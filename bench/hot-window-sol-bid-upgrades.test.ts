/**
 * PMetaTrader-driven upgrades to the hot-window single-sided SOL bid lane:
 *  - base-fee tier floor (`HOT_WINDOW_MIN_BASE_FEE_PCT`),
 *  - configurable top-edge empty gap (`HOT_WINDOW_SOL_BID_TOP_OFFSET_PCT`),
 *  - unfilled upside runaway reset (`HOT_WINDOW_SOL_BID_RUNAWAY_PCT`),
 *  - below-range hold vs price stop (`HOT_WINDOW_SOL_BID_EXIT_ON_BELOW_RANGE`)
 *    plus gap-through fill detection.
 *
 * Every knob defaults to the pre-existing behavior; the unit suites pin the
 * exact default band math (43 bins / 4_956..4_998 at binStep 100 / -35%) and
 * the integration suites run the real paper program loop.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService, type MeteoraDatapiApi } from "../engine/services.js";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  evaluateHotWindowSolBidExit,
  resolveHotWindowSolBidBand,
} from "../engine/hot-window-sol-bid.js";
import { frozenClassifyOorSide } from "../scripts/blood/oracle-entry-band.js";
import {
  evaluateHotWindowEnter,
  evaluateHotWindowExit,
  type HotWindowConfig,
} from "../engine/hot-window.js";
import { planHotWindowSolBid, resolveEntryGatePlan } from "../engine/cycle/entry-geometry.js";
import { HOT_RELOADABLE_CONFIG_FIELD_NAMES } from "../engine/config/fields.js";
import { applyDbConfigOverrides, dbConfigKey, findDbConfigSpec } from "../engine/db-config.js";
import type { StrategyApi } from "../engine/services.js";
import type { PoolState } from "../engine/types.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const SOL = "So11111111111111111111111111111111111111112";
const MEME = "HotWindowUpgradeMeme111111111111111111111111";
const POOL = "HotWindowUpgradePool111111111111111111111111";

const baseCfg: HotWindowConfig = {
  enabled: true,
  entrySizeUsd: 30,
  maxPoolTvlUsd: 25_000,
  minPoolTvlUsd: 500,
  printingRatio1h: 1,
  minSharePct: 0.005,
  maxSharePct: 0.05,
  holdMaxMs: 1_800_000,
  maxTripsPerDay: 30,
  dailyLossHaltUsd: 3,
  maxOpen: 2,
};

// ─── 1. Base-fee tier floor ─────────────────────────────────────────────────

function evalBid(facts: Parameters<typeof evaluateHotWindowSolBidExit>[0]) {
  return evaluateHotWindowSolBidExit({
    ...facts,
    oorSide: frozenClassifyOorSide(facts.lowerBinId, facts.upperBinId, facts.activeBinId),
  });
}

describe("evaluateHotWindowEnter base-fee floor", () => {
  const enter = (input: {
    readonly config: HotWindowConfig;
    readonly baseFeePct?: number | null | undefined;
  }) =>
    evaluateHotWindowEnter({
      config: input.config,
      baseFeePct: input.baseFeePct,
      feeTvlRatio1h: 2,
      tvlUsd: 3_000,
    });

  it("skips the whole check when the floor is unset or 0 (legacy behavior)", () => {
    for (const minBaseFeePct of [undefined, 0, -1, Number.NaN]) {
      const config: HotWindowConfig = { ...baseCfg };
      if (minBaseFeePct !== undefined) config.minBaseFeePct = minBaseFeePct;
      const r = enter({ config, baseFeePct: null });
      expect(r.qualify).toBe(true);
      expect(r.sizeUsd).toBe(30);
    }
  });

  it("fails closed on an unmeasured base fee when armed", () => {
    for (const baseFeePct of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = enter({ config: { ...baseCfg, minBaseFeePct: 2 }, baseFeePct });
      expect(r.qualify).toBe(false);
      expect(r.sizeUsd).toBe(0);
      expect(r.rejectReason).toContain("base fee unknown");
      expect(r.rejectReason).toContain("2%");
    }
  });

  it("rejects a measured fee below the floor with actual vs required named", () => {
    const r = enter({ config: { ...baseCfg, minBaseFeePct: 2 }, baseFeePct: 1 });
    expect(r.qualify).toBe(false);
    expect(r.rejectReason).toContain("1%");
    expect(r.rejectReason).toContain("required 2%");
  });

  it("accepts a measured fee at or above the floor (the 2% and 5% tiers)", () => {
    for (const baseFeePct of [2, 2.5, 5]) {
      const r = enter({ config: { ...baseCfg, minBaseFeePct: 2 }, baseFeePct });
      expect(r.qualify).toBe(true);
      expect(r.sizeUsd).toBe(30);
    }
  });
});

// ─── 2. Configurable top-edge offset gap ────────────────────────────────────

describe("resolveHotWindowSolBidBand top-edge offset", () => {
  it("keeps the default edge byte-identical when the offset is omitted or 0", () => {
    const omitted = resolveHotWindowSolBidBand({
      binStep: 100,
      activeBinId: 5_000,
      depthPct: 0.35,
    });
    const zero = resolveHotWindowSolBidBand({
      binStep: 100,
      activeBinId: 5_000,
      depthPct: 0.35,
      topOffsetPct: 0,
    });
    expect(zero).toEqual(omitted);
    expect(omitted.ok).toBe(true);
    if (!omitted.ok) return;
    expect(omitted.band.bins).toBe(43);
    expect(omitted.band.upperBinId).toBe(4_998);
    expect(omitted.band.lowerBinId).toBe(4_956);
    expect(omitted.band.topOffsetBins).toBe(2);
    expect(omitted.band.requestedTopOffsetPct).toBe(0);
  });

  it("resolves the PMetaTrader -8%..-24% band with an empty gap above the range", () => {
    const r = resolveHotWindowSolBidBand({
      binStep: 100,
      activeBinId: 5_000,
      depthPct: 0.24,
      topOffsetPct: 0.08,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const band = r.band;
    const step = 1.01;
    // 8% needs 9 bins below spot at binStep 100; 24% needs 28 → a 20-bin band.
    expect(band.topOffsetBins).toBe(9);
    expect(band.upperBinId).toBe(4_991);
    expect(band.lowerBinId).toBe(4_972);
    expect(band.bins).toBe(20);
    expect(band.bins).toBeLessThanOrEqual(70);
    expect(band.requestedTopOffsetPct).toBe(0.08);
    // Both edges are COVERED, never under-covered.
    expect(band.coveredTopOffsetPct).toBeCloseTo(1 - step ** -9, 12);
    expect(band.coveredTopOffsetPct).toBeGreaterThanOrEqual(0.08);
    expect(band.coveredDepthPct).toBeCloseTo(1 - step ** -28, 12);
    expect(band.coveredDepthPct).toBeGreaterThanOrEqual(0.24);
    expect(band.maxAchievableDepthPct).toBeGreaterThanOrEqual(band.coveredDepthPct);
  });

  it("plans the exact gapped band with the dip depth measured from the active bin", () => {
    const pool = makePool({
      tokenX: MEME,
      tokenY: SOL,
      binStep: 100,
      activeBinId: 5_000,
      currentPrice: 1,
    });
    const planned = planHotWindowSolBid({
      pool,
      config: {
        hotWindowSingleSidedSolEnabled: true,
        hotWindowSolBidDepthPct: 0.24,
        hotWindowSolBidTopOffsetPct: 0.08,
      },
      strategySpec: "spot",
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.upperBinId).toBe(4_991);
    expect(planned.plan.lowerBinId).toBe(4_972);
    expect(planned.plan.bandBins).toBe(20);
    // Upper × lower edge distance from the active bin (20 bins + 9 - 1 = 28).
    expect(planned.plan.dipOffsetBins).toBe(28);
    expect(planned.plan.dipOffsetPct).toBe(0.24);

    const gated = resolveEntryGatePlan({
      decision: { positionMode: "hot-window", entryBelowSpotBidAsk: planned.plan },
      pool,
      config: {
        hotWindowSingleSidedSolEnabled: true,
        hotWindowSolBidDepthPct: 0.24,
        hotWindowSolBidTopOffsetPct: 0.08,
        solBidResearchEnabled: false,
        paperTrading: true,
        launchRunnerDipPct: 0.12,
        launchRunnerHalfWidthBins: 5,
        maxRebalanceRangeBins: 50,
        runnerSellLadderEnabled: false,
        runnerSellLadderGapBins: 1,
        runnerSellLadderHalfWidthBins: 5,
      },
      rangeHalfWidth: 20,
      runnerEntry: false,
      strategy: {
        recommendBinRange: () => {
          throw new Error("explicit gapped bounds must not be re-derived");
        },
      } satisfies Pick<StrategyApi, "recommendBinRange">,
    });
    expect(gated.ok).toBe(true);
    if (!gated.ok) return;
    expect(gated.plan.upperBinId).toBe(4_991);
    expect(gated.plan.lowerBinId).toBe(4_972);
  });

  it("refuses a plan that does not keep the empty-bin margin below market", () => {
    const pool = makePool({ tokenX: MEME, tokenY: SOL, binStep: 100, activeBinId: 5_000 });
    const gated = resolveEntryGatePlan({
      decision: {
        positionMode: "hot-window",
        entryBelowSpotBidAsk: {
          strategySpec: "spot",
          forceSingleSided: "y",
          lowerBinId: 4_999,
          upperBinId: 4_999,
          dipOffsetBins: 1,
          dipOffsetPct: 0.01,
          bandBins: 1,
        },
      },
      pool,
      config: {
        hotWindowSingleSidedSolEnabled: true,
        hotWindowSolBidDepthPct: 0.35,
        hotWindowSolBidTopOffsetPct: 0,
        solBidResearchEnabled: false,
        paperTrading: true,
        launchRunnerDipPct: 0.12,
        launchRunnerHalfWidthBins: 5,
        maxRebalanceRangeBins: 50,
        runnerSellLadderEnabled: false,
        runnerSellLadderGapBins: 1,
        runnerSellLadderHalfWidthBins: 5,
      },
      rangeHalfWidth: 20,
      runnerEntry: false,
      strategy: {
        recommendBinRange: () => ({ lowerBinId: 4_980, upperBinId: 5_020 }),
      },
    });
    expect(gated.ok).toBe(false);
    if (gated.ok) return;
    expect(gated.reason).toContain("[hot-window-sol-bid]");
    expect(gated.reason).toContain("empty bin");
  });

  it("fails closed on an invalid or non-shrinkable top offset (never clamps)", () => {
    const atDepth = resolveHotWindowSolBidBand({
      binStep: 100,
      activeBinId: 5_000,
      depthPct: 0.24,
      topOffsetPct: 0.24,
    });
    expect(atDepth.ok).toBe(false);
    if (!atDepth.ok) expect(atDepth.reason).toContain("must be below the requested depth");

    for (const topOffsetPct of [-0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = resolveHotWindowSolBidBand({
        binStep: 100,
        activeBinId: 5_000,
        depthPct: 0.24,
        topOffsetPct,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("[hot-window-sol-bid]");
    }

    const tooWide = resolveHotWindowSolBidBand({
      binStep: 100,
      activeBinId: 5_000,
      depthPct: 0.7,
      topOffsetPct: 0.08,
    });
    expect(tooWide.ok).toBe(false);
    if (!tooWide.ok) expect(tooWide.reason).toContain("refusing to shrink");
  });
});

// ─── 3. Unfilled upside runaway reset ───────────────────────────────────────

describe("evaluateHotWindowSolBidExit runaway reset", () => {
  const band = { lowerBinId: 4_956, upperBinId: 4_998 };
  const runaway = {
    ...band,
    filled: false,
    binStep: 100,
    entryActiveBinId: 5_000,
    runawayPct: 0.22,
  } as const;

  it("closes an unfilled bid at +22% but holds it at +21%", () => {
    // 1.01^20 - 1 = +22.02%; 1.01^19 - 1 = +20.81%.
    expect(evalBid({ ...runaway, activeBinId: 5_020 })).toBe("runaway");
    expect(evalBid({ ...runaway, activeBinId: 5_019 })).toBeNull();
  });

  it("is off when runawayPct is 0/absent (bid rests above its band)", () => {
    for (const runawayPct of [0, undefined]) {
      expect(evalBid({ ...runaway, activeBinId: 5_100, runawayPct })).toBeNull();
    }
  });

  it("fails open when the entry anchor or binStep is missing/invalid", () => {
    expect(
      evalBid({
        ...runaway,
        activeBinId: 5_100,
        entryActiveBinId: null,
      }),
    ).toBeNull();
    expect(evalBid({ ...runaway, activeBinId: 5_100, binStep: undefined })).toBeNull();
    expect(evalBid({ ...runaway, activeBinId: 5_100, binStep: Number.NaN })).toBeNull();
    expect(evalBid({ ...runaway, activeBinId: 5_100, entryActiveBinId: 5_000.5 })).toBeNull();
  });

  it("still books a filled-and-recovered bag as oor, never runaway", () => {
    expect(evalBid({ ...runaway, activeBinId: 5_100, filled: true })).toBe("oor");
    // The unfilled runaway verdict stays a reset above the threshold.
    expect(evalBid({ ...runaway, activeBinId: 5_100 })).toBe("runaway");
    expect(evalBid({ ...runaway, activeBinId: 5_019 })).toBeNull();
  });

  it("holds in-range and unknown reads", () => {
    expect(evalBid({ ...runaway, activeBinId: 4_990 })).toBeNull();
    expect(evalBid({ ...runaway, activeBinId: Number.NaN })).toBeNull();
  });
});

// ─── 4. Below-range hold + gap-through recovery ─────────────────────────────

describe("evaluateHotWindowExit configurable below-range stop", () => {
  const band = { lowerBinId: 4_956, upperBinId: 4_998 };
  const bid = (overrides: {
    readonly activeBinId: number;
    readonly filled?: boolean;
    readonly exitOnBelowRange?: boolean;
  }) => {
    const baseFacts = {
      ...band,
      activeBinId: overrides.activeBinId,
      filled: overrides.filled ?? false,
      oorSide: frozenClassifyOorSide(band.lowerBinId, band.upperBinId, overrides.activeBinId),
    };
    const belowMarketBid =
      overrides.exitOnBelowRange === undefined
        ? baseFacts
        : { ...baseFacts, exitOnBelowRange: overrides.exitOnBelowRange };
    return {
      config: baseCfg,
      ageMs: 5_000,
      outOfRangeSince: 1,
      halted: false,
      belowMarketBid,
    };
  };

  it("stops at the lower edge by default (exitOnBelowRange true)", () => {
    expect(evaluateHotWindowExit(bid({ activeBinId: 4_955 }))).toEqual({
      exit: true,
      reason: "oor",
    });
  });

  it("holds a blown-through dip when exitOnBelowRange is false", () => {
    const held = evaluateHotWindowExit(
      bid({ activeBinId: 4_931, filled: true, exitOnBelowRange: false }),
    );
    expect(held).toEqual({ exit: false });
    // The timebox still bounds the held dip.
    expect(
      evaluateHotWindowExit({
        ...bid({ activeBinId: 4_931, exitOnBelowRange: false }),
        ageMs: baseCfg.holdMaxMs,
      }),
    ).toEqual({ exit: true, reason: "timebox" });
    // The daily halt stays sovereign.
    expect(
      evaluateHotWindowExit({
        ...bid({ activeBinId: 4_931, exitOnBelowRange: false }),
        halted: true,
      }),
    ).toEqual({ exit: true, reason: "halt" });
  });

  it("sells a recovered filled bag above the band on the hold path", () => {
    expect(
      evaluateHotWindowExit(bid({ activeBinId: 5_010, filled: true, exitOnBelowRange: false })),
    ).toEqual({ exit: true, reason: "oor" });
    // Still unfilled above the band → resting (until the timebox).
    expect(
      evaluateHotWindowExit(bid({ activeBinId: 5_010, filled: false, exitOnBelowRange: false })),
    ).toEqual({ exit: false });
  });

  it("returns the runaway verdict ahead of the timebox", () => {
    const exit = evaluateHotWindowExit({
      config: baseCfg,
      ageMs: 5_000,
      outOfRangeSince: 1,
      halted: false,
      belowMarketBid: {
        ...band,
        activeBinId: 5_020,
        filled: false,
        binStep: 100,
        entryActiveBinId: 5_000,
        runawayPct: 0.22,
        oorSide: frozenClassifyOorSide(band.lowerBinId, band.upperBinId, 5_020),
      },
    });
    expect(exit).toEqual({ exit: true, reason: "runaway" });
  });
});

// ─── 5. Config registration (defaults, bounds, hot-reload, DB sidecar) ──────

const UPGRADE_KEYS = [
  "HOT_WINDOW_MIN_BASE_FEE_PCT",
  "HOT_WINDOW_SOL_BID_TOP_OFFSET_PCT",
  "HOT_WINDOW_SOL_BID_RUNAWAY_PCT",
  "HOT_WINDOW_SOL_BID_EXIT_ON_BELOW_RANGE",
] as const;

const UPGRADE_FIELDS = [
  "hotWindowMinBaseFeePct",
  "hotWindowSolBidTopOffsetPct",
  "hotWindowSolBidRunawayPct",
  "hotWindowSolBidExitOnBelowRange",
] as const;

async function loadConfig(): Promise<AppConfig> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

describe("hot-window upgrade config registration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults preserve 100% of the existing lane behavior", async () => {
    for (const key of UPGRADE_KEYS) vi.stubEnv(key, undefined);
    const cfg = await loadConfig();
    expect(cfg.hotWindowMinBaseFeePct).toBe(0);
    expect(cfg.hotWindowSolBidTopOffsetPct).toBe(0);
    expect(cfg.hotWindowSolBidRunawayPct).toBe(0);
    expect(cfg.hotWindowSolBidExitOnBelowRange).toBe(true);
  });

  it("clamps to the documented bounds and parses the boolean", async () => {
    vi.stubEnv("HOT_WINDOW_MIN_BASE_FEE_PCT", "99");
    vi.stubEnv("HOT_WINDOW_SOL_BID_TOP_OFFSET_PCT", "0.9");
    vi.stubEnv("HOT_WINDOW_SOL_BID_RUNAWAY_PCT", "-1");
    vi.stubEnv("HOT_WINDOW_SOL_BID_EXIT_ON_BELOW_RANGE", "false");
    const cfg = await loadConfig();
    expect(cfg.hotWindowMinBaseFeePct).toBe(20);
    expect(cfg.hotWindowSolBidTopOffsetPct).toBe(0.75);
    expect(cfg.hotWindowSolBidRunawayPct).toBe(0);
    expect(cfg.hotWindowSolBidExitOnBelowRange).toBe(false);
  });

  it("is hot-reloadable and DB-settable", () => {
    for (const field of UPGRADE_FIELDS) {
      expect(HOT_RELOADABLE_CONFIG_FIELD_NAMES.has(field), `${field} must hot-reload`).toBe(true);
    }
    for (const key of UPGRADE_KEYS) {
      expect(findDbConfigSpec(key), `${key} must be DB-overridable`).toBeDefined();
    }
    expect(findDbConfigSpec("HOT_WINDOW_MIN_BASE_FEE_PCT")?.default).toBe(0);
    expect(findDbConfigSpec("HOT_WINDOW_SOL_BID_TOP_OFFSET_PCT")?.default).toBe(0);
    expect(findDbConfigSpec("HOT_WINDOW_SOL_BID_RUNAWAY_PCT")?.default).toBe(0);

    const base = asOwner<AppConfig>({
      hotWindowMinBaseFeePct: 0,
      hotWindowSolBidTopOffsetPct: 0,
      hotWindowSolBidRunawayPct: 0,
      hotWindowSolBidExitOnBelowRange: true,
    });
    const overridden = applyDbConfigOverrides(
      base,
      new Map([
        [dbConfigKey("HOT_WINDOW_MIN_BASE_FEE_PCT"), "2.5"],
        [dbConfigKey("HOT_WINDOW_SOL_BID_TOP_OFFSET_PCT"), "0.08"],
        [dbConfigKey("HOT_WINDOW_SOL_BID_RUNAWAY_PCT"), "0.22"],
        [dbConfigKey("HOT_WINDOW_SOL_BID_EXIT_ON_BELOW_RANGE"), "false"],
      ]),
    );
    expect(overridden.hotWindowMinBaseFeePct).toBe(2.5);
    expect(overridden.hotWindowSolBidTopOffsetPct).toBe(0.08);
    expect(overridden.hotWindowSolBidRunawayPct).toBe(0.22);
    expect(overridden.hotWindowSolBidExitOnBelowRange).toBe(false);
  });
});

// ─── End-to-end paper lane ─────────────────────────────────────────────────

interface BidCycleResult {
  readonly decisions: ReadonlyArray<DecisionRow>;
  readonly positions: ReadonlyArray<PositionRecord>;
}

function seedHotPool(activeBinId = 5_000, overrides: Partial<PoolState> = {}) {
  return makePool({
    address: POOL,
    tokenX: MEME,
    tokenY: SOL,
    tokenXSymbol: "MEME",
    tokenYSymbol: "SOL",
    binStep: 100,
    activeBinId,
    currentPrice: 1,
    tvlUsd: 3_000,
    volume24hUsd: 40_000,
    fees24hUsd: 400,
    ...overrides,
  });
}

function hotDatapi(baseFeePct: number | null = null): MeteoraDatapiApi {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === POOL
          ? makeDatapiStats({
              address: POOL,
              tvlUsd: 3_000,
              volume24hUsd: 40_000,
              fees24hUsd: 400,
              feeTvlRatio1h: 2,
              currentPrice: 1,
              tokenXSymbol: "MEME",
              tokenYSymbol: "SOL",
              tokenXPriceUsd: 1,
              tokenYPriceUsd: 150,
              baseFeePct,
            })
          : null,
      ),
  };
}

const BID_LANE_CONFIG: Partial<AppConfig> = {
  watchlistPools: [POOL],
  paperTrading: true,
  paperPortfolioUsd: 10_000,
  hotWindowEnabled: true,
  hotWindowEntrySizeUsd: 30,
  hotWindowHoldMaxMs: 1_800_000,
  hotWindowSingleSidedSolEnabled: true,
  hotWindowSolBidDepthPct: 0.35,
  // Keep the normal lane out of the pool so every ENTER must come from the
  // hot lane (the hot lane is the only owner of this pool's entry).
  minPoolTvlUsd: 50_000,
  scanIntervalMs: 3_600_000,
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Run N cycles inside ONE provided layer, applying `before` before each. */
async function runBidCycles(
  layer: ReturnType<typeof makeTestLayer>,
  beforeEachCycle: ReadonlyArray<(() => void | Promise<void>) | undefined>,
): Promise<ReadonlyArray<BidCycleResult>> {
  const test = Effect.gen(function* () {
    const audit = yield* AuditService;
    const db = yield* DbService;
    const cycles: BidCycleResult[] = [];
    for (const before of beforeEachCycle) {
      if (before !== undefined) yield* Effect.promise(async () => before());
      yield* runProgramCycle(program);
      cycles.push({
        decisions: yield* audit.getRecentDecisions(100),
        positions: yield* db.getAllPositions(),
      });
    }
    return cycles;
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<BidCycleResult>, Error, never>>(
      Effect.provide(test, layer),
    ),
  );
}

function hotEntered(result: BidCycleResult): boolean {
  return result.decisions.some((d) => d.action === "ENTER" && d.executed);
}

function exitReason(result: BidCycleResult): string | null {
  const exit = result.decisions.find(
    (d) => d.action === "EXIT" && d.executed && d.reasoning.includes("[hot-window:"),
  );
  return exit?.reasoning ?? null;
}

describe("hot-window SOL bid upgrades (paper program)", () => {
  it("skips an ENTER below the base-fee floor and admits the 5% tier", async () => {
    const rejected = makeTestLayer({
      adapter: makeAdapter({ [POOL]: seedHotPool() }),
      datapi: hotDatapi(1),
      configOverrides: { ...BID_LANE_CONFIG, hotWindowMinBaseFeePct: 2 },
    });
    const skipped = await runBidCycles(rejected, [undefined]);
    expect(skipped[0]!.positions).toHaveLength(0);
    expect(hotEntered(skipped[0]!)).toBe(false);

    const admitted = makeTestLayer({
      adapter: makeAdapter({ [POOL]: seedHotPool() }),
      datapi: hotDatapi(5),
      configOverrides: { ...BID_LANE_CONFIG, hotWindowMinBaseFeePct: 2 },
    });
    const entered = await runBidCycles(admitted, [undefined]);
    expect(entered[0]!.positions.filter((p) => p.positionMode === "hot-window")).toHaveLength(1);
    expect(hotEntered(entered[0]!)).toBe(true);
  }, 30_000);

  it("fails closed on an unmeasured base fee when the floor is armed", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: seedHotPool() }),
      datapi: hotDatapi(null),
      configOverrides: { ...BID_LANE_CONFIG, hotWindowMinBaseFeePct: 2 },
    });
    const result = await runBidCycles(layer, [undefined]);
    expect(result[0]!.positions).toHaveLength(0);
    expect(hotEntered(result[0]!)).toBe(false);
  }, 20_000);

  it("enters the exact -8%..-24% gapped band single-sided", async () => {
    const pool = seedHotPool();
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: pool }),
      datapi: hotDatapi(5),
      configOverrides: {
        ...BID_LANE_CONFIG,
        hotWindowSolBidDepthPct: 0.24,
        hotWindowSolBidTopOffsetPct: 0.08,
      },
    });
    const resolved = resolveHotWindowSolBidBand({
      binStep: 100,
      activeBinId: 5_000,
      depthPct: 0.24,
      topOffsetPct: 0.08,
    });
    if (!resolved.ok) throw new Error(resolved.reason);
    const cycles = await runBidCycles(layer, [undefined]);
    const bid = cycles[0]!.positions.find((p) => p.positionMode === "hot-window");
    expect(bid).toBeDefined();
    expect(bid!.lowerBinId).toBe(resolved.band.lowerBinId);
    expect(bid!.upperBinId).toBe(resolved.band.upperBinId);
    expect(bid!.entryAmountXUsd).toBe(0);
    expect(bid!.entryAmountYUsd).toBe(30);
    // The top edge sits at least -8% below spot.
    expect(1 - 1.01 ** -(5_000 - bid!.upperBinId)).toBeGreaterThanOrEqual(0.08);
  }, 30_000);

  it("resets an unfilled bid on a +22% runaway but holds at +21%", async () => {
    const pool = seedHotPool();
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: pool }),
      datapi: hotDatapi(5),
      configOverrides: { ...BID_LANE_CONFIG, hotWindowSolBidRunawayPct: 0.22 },
    });
    const cycles = await runBidCycles(layer, [
      undefined,
      // +20.81% above the 5_000 entry anchor: below the runaway threshold.
      async () => {
        await sleep(2);
        pool.activeBinId = 5_019;
        pool.currentPrice = 1.01 ** 19;
      },
      // +22.02%: the unfilled bid is closed and re-centered.
      async () => {
        await sleep(2);
        pool.activeBinId = 5_020;
        pool.currentPrice = 1.01 ** 20;
      },
    ]);
    const bid = cycles[0]!.positions.find((p) => p.positionMode === "hot-window");
    expect(bid).toBeDefined();
    // The entry anchor is persisted on the real paper book (the runaway basis).
    expect(bid!.valuationAnchorBinId).toBe(5_000);
    // Cycle 2 holds: the bid rests above its band below the threshold, and the
    // persisted anchor is unchanged by the per-cycle scan (never re-derived
    // from the current active bin).
    const heldBid = cycles[1]!.positions.find((p) => p.positionId === bid!.positionId);
    expect(heldBid).toBeDefined();
    expect(heldBid!.valuationAnchorBinId).toBe(5_000);
    expect(exitReason(cycles[1]!)).toBeNull();
    // Cycle 3 closes it with the audited runaway tag.
    expect(cycles[2]!.positions.some((p) => p.positionId === bid!.positionId)).toBe(false);
    expect(exitReason(cycles[2]!)).toContain("[hot-window:runaway]");
  }, 30_000);

  it("holds a below-range dip when exitOnBelowRange=false and sells the gap-through recovery", async () => {
    const pool = seedHotPool();
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: pool }),
      datapi: hotDatapi(5),
      configOverrides: {
        ...BID_LANE_CONFIG,
        enableSnapshotCapture: true,
        hotWindowSolBidExitOnBelowRange: false,
      },
    });
    const band = resolveHotWindowSolBidBand({
      binStep: 100,
      activeBinId: 5_000,
      depthPct: 0.35,
    });
    if (!band.ok) throw new Error(band.reason);
    const cycles = await runBidCycles(layer, [
      undefined,
      // A wick BELOW the lower edge: held, not stopped (LAMPORT), while the
      // dip stays inside the sovereign loss cap (a -44% crash is covered by
      // the separate `[position-loss-cap]` exit, not this lane). Each cycle
      // stamps a fresh pool timestamp so the snapshot row (keyed by it) lands
      // inside the position's lifetime instead of colliding with entry.
      async () => {
        await sleep(2);
        pool.activeBinId = band.band.lowerBinId - 1;
        pool.currentPrice = 1.01 ** -(5_000 - pool.activeBinId);
        pool.timestamp = Date.now();
      },
      // Bounce back ABOVE the band: the below-band snapshot proves the bid was
      // crossed (gap-through fill), so this is a filled recovery SALE.
      async () => {
        await sleep(2);
        pool.activeBinId = band.band.upperBinId + 10;
        pool.currentPrice = 1.05;
        pool.timestamp = Date.now();
      },
    ]);
    const bid = cycles[0]!.positions.find((p) => p.positionMode === "hot-window");
    expect(bid).toBeDefined();
    expect(bid!.lowerBinId).toBe(band.band.lowerBinId);
    expect(bid!.upperBinId).toBe(band.band.upperBinId);
    // Cycle 2: the blown-through dip is HELD (no exit).
    expect(cycles[1]!.positions.some((p) => p.positionId === bid!.positionId)).toBe(true);
    expect(exitReason(cycles[1]!)).toBeNull();
    // Cycle 3: recovery above the band exits as a filled round-trip.
    expect(cycles[2]!.positions.some((p) => p.positionId === bid!.positionId)).toBe(false);
    expect(exitReason(cycles[2]!)).toContain("[hot-window:oor]");
    expect(exitReason(cycles[2]!)).toContain("filled=true");
  }, 30_000);
});
