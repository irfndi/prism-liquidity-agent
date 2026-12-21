import { describe, expect, it } from "vitest";
import {
  evaluateBidaskFlip,
  planBidaskFlipRange,
  type BidaskFlipFacts,
} from "../engine/bidask-flip.js";
import {
  evaluateBonusStage,
  evaluateBonusStageSupport,
  type BonusStageFacts,
} from "../engine/bonus-stage.js";
import {
  computeShortWindowVolumes,
  evaluateHotWindowEnter,
  type HotWindowConfig,
} from "../engine/hot-window.js";
import { computeSupertrendState } from "../engine/ta-signals.js";
import { planTpRearm } from "../engine/tp-rearm.js";
import { aggregateGeckoOhlcvBars, type GeckoOhlcvBar } from "../engine/gecko-ohlcv-service.js";

const flipBase: BidaskFlipFacts = {
  enabled: true,
  entryDistribution: "bidask",
  positionMode: "normal",
  launchRunner: false,
  paperTrading: false,
  positionPubKey: "pubkey",
  staleRead: false,
  activeBinId: 90,
  lowerBinId: 100,
  upperBinId: 140,
  timeSinceRebalanceMs: 3_600_000,
  cooldownMs: 1_800_000,
  feeDensityPerDay: 0.01,
  minFeeDensityPerDay: 0.002,
  known24hPriceChangePct: 0.05,
  maxDrawdown24hPct: 0.25,
  bonusStageActive: false,
  halfWidthBins: 20,
  gapBins: 1,
};

describe("bidask flip-up", () => {
  it("plans an ask ladder wholly above the active bin", () => {
    expect(planBidaskFlipRange({ activeBinId: 90, halfWidthBins: 20, gapBins: 1 })).toEqual({
      newLowerBinId: 91,
      newUpperBinId: 131,
    });
    expect(planBidaskFlipRange({ activeBinId: 90, halfWidthBins: 0, gapBins: 1 })).toBeNull();
    expect(planBidaskFlipRange({ activeBinId: 90, halfWidthBins: 20, gapBins: 0 })).toBeNull();
    expect(planBidaskFlipRange({ activeBinId: 90.5, halfWidthBins: 20, gapBins: 1 })).toBeNull();
  });

  it("flips an OOR-below bid-ask position holding the token bag", () => {
    const decision = evaluateBidaskFlip(flipBase);
    expect(decision.flip).toBe(true);
    expect(decision.range).toEqual({ newLowerBinId: 91, newUpperBinId: 131 });
    expect(decision.reason).toContain("[bidask-flip]");
  });

  it("fails closed on every eligibility guard", () => {
    expect(evaluateBidaskFlip({ ...flipBase, enabled: false }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, entryDistribution: "spot" }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, entryDistribution: null }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, positionMode: "launch" }).flip).toBe(false);
    expect(
      evaluateBidaskFlip({ ...flipBase, positionMode: "launch", launchRunner: true }).flip,
    ).toBe(false);
    // The launchRunner flag ALONE (legacy dip-offset mislabel on a normal
    // row) must not block the normal lane — proper runners are launch-mode.
    expect(evaluateBidaskFlip({ ...flipBase, launchRunner: true }).flip).toBe(true);
    expect(
      evaluateBidaskFlip({ ...flipBase, paperTrading: true, positionPubKey: "live-key" }).flip,
    ).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, staleRead: true }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, bonusStageActive: true }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, activeBinId: 100 }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, activeBinId: 150 }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, timeSinceRebalanceMs: 1000 }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, feeDensityPerDay: null }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, feeDensityPerDay: 0.001 }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, known24hPriceChangePct: -0.3 }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, known24hPriceChangePct: null }).flip).toBe(false);
    expect(evaluateBidaskFlip({ ...flipBase, halfWidthBins: 0 }).flip).toBe(false);
  });

  it("allows paper-only positions (no live key) and disabled fee-density floor", () => {
    expect(
      evaluateBidaskFlip({
        ...flipBase,
        paperTrading: true,
        positionPubKey: null,
        minFeeDensityPerDay: 0,
        feeDensityPerDay: null,
      }).flip,
    ).toBe(true);
  });
});

describe("bonus stage", () => {
  const rising = Array.from({ length: 30 }, (_, i) => 100 + i);
  const risingHighs = rising.map((v) => v + 0.5);
  const risingLows = rising.map((v) => v - 0.5);
  const supertrend = computeSupertrendState(rising, risingHighs, risingLows);
  if (supertrend === null) throw new Error("expected supertrend state");

  it("detects an up supertrend line as support touch", () => {
    expect(supertrend.direction).toBe("up");
    expect(Number.isFinite(supertrend.value)).toBe(true);
    const support = evaluateBonusStageSupport({
      timeframes: [
        {
          label: "supertrend-1h",
          closes: rising,
          highs: risingHighs,
          lows: risingLows,
        },
      ],
      dailySupportPrice: null,
      dailyAtSupport: false,
      dailyBrokenSupport: false,
      currentPrice: supertrend.value,
      tolerancePct: 0.01,
    });
    expect(support.touched).toBe(true);
    expect(support.source).toBe("supertrend-1h");
    expect(support.supportLevel).toBeCloseTo(supertrend.value, 8);
  });

  it("uses daily fib support within tolerance", () => {
    const support = evaluateBonusStageSupport({
      timeframes: [],
      dailySupportPrice: 90,
      dailyAtSupport: false,
      dailyBrokenSupport: false,
      currentPrice: 91.5,
      tolerancePct: 0.02,
    });
    expect(support.touched).toBe(true);
    expect(support.source).toBe("daily-support");
  });

  const stageBase: BonusStageFacts = {
    enabled: true,
    entryDistribution: "bidask",
    positionMode: "normal",
    launchRunner: false,
    activeBinId: 90,
    lowerBinId: 100,
    upperBinId: 140,
    currentPrice: 100,
    outOfRangeSinceMs: 1_000,
    stageStartedAtMs: null,
    stageSupportLevel: null,
    nowMs: 10_000,
    maxHoldMs: 60_000,
    invalidationStopPct: 0.08,
    support: {
      touched: true,
      supportLevel: 100,
      brokenSupport: false,
      source: "daily-support",
    },
  };

  it("starts once on a touched support and then holds", () => {
    const start = evaluateBonusStage(stageBase);
    expect(start.active).toBe(true);
    expect(start.startNow).toBe(true);
    const hold = evaluateBonusStage({ ...stageBase, stageStartedAtMs: 5_000 });
    expect(hold.active).toBe(true);
    expect(hold.startNow).toBe(false);
  });

  it("invalidates on broken support or a break below the invalidation stop", () => {
    const broken = evaluateBonusStage({
      ...stageBase,
      stageStartedAtMs: 5_000,
      support: { ...stageBase.support, brokenSupport: true },
    });
    expect(broken.active).toBe(false);
    expect(broken.invalidated).toBe(true);
    expect(broken.clearStage).toBe(true);
    const stopped = evaluateBonusStage({
      ...stageBase,
      stageStartedAtMs: 5_000,
      currentPrice: 90,
    });
    expect(stopped.invalidated).toBe(true);
  });

  it("invalidates against the persisted stage support level even when current support is untouched", () => {
    const stopped = evaluateBonusStage({
      ...stageBase,
      stageStartedAtMs: 5_000,
      stageSupportLevel: 100,
      currentPrice: 90,
      support: {
        touched: false,
        supportLevel: null,
        brokenSupport: false,
        source: null,
      },
    });
    expect(stopped.active).toBe(false);
    expect(stopped.invalidated).toBe(true);
  });

  it("expires the token-side hold at the time-box", () => {
    const expired = evaluateBonusStage({
      ...stageBase,
      stageStartedAtMs: 5_000,
      nowMs: 70_000,
    });
    expect(expired.active).toBe(false);
    expect(expired.expired).toBe(true);
  });

  it("clears an active stage once price is no longer below the range", () => {
    const backInRange = evaluateBonusStage({
      ...stageBase,
      activeBinId: 110,
      stageStartedAtMs: 5_000,
      support: { ...stageBase.support, touched: false },
    });
    expect(backInRange.active).toBe(false);
    expect(backInRange.clearStage).toBe(true);
  });

  it("does not start when support was not touched", () => {
    const idle = evaluateBonusStage({
      ...stageBase,
      support: { ...stageBase.support, touched: false, supportLevel: null },
    });
    expect(idle.active).toBe(false);
    expect(idle.startNow).toBe(false);
  });
});

describe("tp re-arm", () => {
  it("plans a below-market single-sided quote bid inside the window", () => {
    const plan = planTpRearm({
      rearmAtMs: 1_000,
      nowMs: 61_000,
      windowMs: 3_600_000,
      binStep: 100,
      dipPct: 0.03,
      halfWidthBins: 20,
    });
    expect(plan).not.toBeNull();
    expect(plan?.singleSidedSide).toBe("y");
    expect(plan?.dipOffsetBins).toBeLessThan(-20);
  });

  it("fails closed outside the window or on unusable inputs", () => {
    const base = {
      rearmAtMs: 1_000,
      nowMs: 61_000,
      windowMs: 60_000,
      binStep: 100,
      dipPct: 0.03,
      halfWidthBins: 20,
    };
    expect(planTpRearm({ ...base, rearmAtMs: null })).toBeNull();
    expect(planTpRearm({ ...base, nowMs: 100_000 })).toBeNull();
    expect(planTpRearm({ ...base, dipPct: 0 })).toBeNull();
    expect(planTpRearm({ ...base, halfWidthBins: 0 })).toBeNull();
  });
});

describe("short-window volume trigger", () => {
  const readings = [
    { tsMs: 0, volume24hUsd: 1_000_000 },
    { tsMs: 60_000, volume24hUsd: 1_050_000 },
    { tsMs: 120_000, volume24hUsd: 1_100_000 },
    { tsMs: 180_000, volume24hUsd: 1_150_000 },
    { tsMs: 240_000, volume24hUsd: 1_200_000 },
    { tsMs: 300_000, volume24hUsd: 1_210_000 },
  ];

  it("computes 1m and 5m volume from rolling-24h snapshot deltas", () => {
    const volumes = computeShortWindowVolumes({
      readings: [...readings].reverse(),
      nowMs: 300_000,
      maxStalenessMs: 120_000,
    });
    expect(volumes.volume1mUsd).toBeCloseTo(10_000, 6);
    expect(volumes.volume5mUsd).toBeCloseTo(210_000, 6);
  });

  it("fails closed on stale or insufficient history", () => {
    expect(
      computeShortWindowVolumes({
        readings,
        nowMs: 1_000_000,
        maxStalenessMs: 120_000,
      }),
    ).toEqual({ volume1mUsd: null, volume5mUsd: null });
    expect(
      computeShortWindowVolumes({
        readings: readings.slice(0, 3),
        nowMs: 120_000,
        maxStalenessMs: 120_000,
      }),
    ).toEqual({ volume1mUsd: 50_000, volume5mUsd: null });
    expect(computeShortWindowVolumes({ readings: [], nowMs: 300_000 })).toEqual({
      volume1mUsd: null,
      volume5mUsd: null,
    });
  });

  const hotConfig: HotWindowConfig = {
    enabled: true,
    entrySizeUsd: 100,
    maxPoolTvlUsd: 500_000,
    minPoolTvlUsd: 1_000,
    printingRatio1h: 999,
    minSharePct: 0.001,
    maxSharePct: 0.5,
    holdMaxMs: 600_000,
    maxTripsPerDay: 10,
    dailyLossHaltUsd: 5,
    maxOpen: 2,
    shortWindowVolume: { minVolume1mUsd: 50_000, minVolume5mUsd: 200_000 },
  };

  it("qualifies a pool on the short-window volume trigger alone", () => {
    const result = evaluateHotWindowEnter({
      config: hotConfig,
      feeTvlRatio1h: null,
      tvlUsd: 100_000,
      volume1mUsd: 60_000,
      volume5mUsd: 250_000,
    });
    expect(result.qualify).toBe(true);
  });

  it("rejects when either short-window floor is missed or unknown", () => {
    expect(
      evaluateHotWindowEnter({
        config: hotConfig,
        feeTvlRatio1h: null,
        tvlUsd: 100_000,
        volume1mUsd: 40_000,
        volume5mUsd: 250_000,
      }).qualify,
    ).toBe(false);
    expect(
      evaluateHotWindowEnter({
        config: hotConfig,
        feeTvlRatio1h: null,
        tvlUsd: 100_000,
        volume1mUsd: 60_000,
        volume5mUsd: 150_000,
      }).qualify,
    ).toBe(false);
    expect(
      evaluateHotWindowEnter({
        config: hotConfig,
        feeTvlRatio1h: null,
        tvlUsd: 100_000,
        volume1mUsd: null,
        volume5mUsd: 250_000,
      }).qualify,
    ).toBe(false);
  });
});

describe("gecko ohlcv aggregation", () => {
  it("aggregates bars into higher-timeframe buckets", () => {
    const bars: GeckoOhlcvBar[] = [
      { timestampSec: 0, open: 1, high: 2, low: 0.5, close: 1.5, volumeQuote: 10 },
      { timestampSec: 3600, open: 1.5, high: 3, low: 1, close: 2, volumeQuote: 20 },
      { timestampSec: 7200, open: 2, high: 2.5, low: 1.5, close: 1.8, volumeQuote: 30 },
    ];
    expect(aggregateGeckoOhlcvBars(bars, 7200)).toEqual([
      {
        timestampSec: 0,
        open: 1,
        high: 3,
        low: 0.5,
        close: 2,
        volumeQuote: 30,
      },
      {
        timestampSec: 7200,
        open: 2,
        high: 2.5,
        low: 1.5,
        close: 1.8,
        volumeQuote: 30,
      },
    ]);
    expect(aggregateGeckoOhlcvBars(bars, 0)).toEqual([]);
  });
});
