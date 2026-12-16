import { describe, expect, it } from "vitest";
import { MAX_SINGLE_POSITION_WIDTH_BINS } from "../engine/strategy-service.js";
import { computeSupertrendState, type TaSignal } from "../engine/ta-signals.js";
import {
  buildSupportRangeEntryMeta,
  evaluateSupportRangeLifecycleExit,
  isSupportRangeExtendedPeak,
  parseSupportRangeEntryMeta,
  resolveSupportRangePlan,
  resolveSupportRangeTarget,
  selectNearestCredibleSupport,
  serializeSupportRangeEntryMeta,
  supportRangeActive,
  supportRangeBoundsUsable,
  supportRangeMaxWidthBins,
  supportRangeMetaKey,
  supportRangeWidthOk,
  SUPPORT_RANGE_MIN_SIDE_BINS,
  type SupportRangeConfig,
  type SupportRangePlan,
} from "../engine/support-range.js";
import {
  splitTwoSidedEntryLegsUsd,
  TWO_SIDED_ENTRY_LEG_SPLIT_PCT,
} from "../engine/entry-sizing.js";

const BASE_CONFIG: SupportRangeConfig = {
  defaultLowerPct: 0.5,
  extendedLowerPct: 0.7,
  upperPct: 0.05,
  athExtremeProximity: 0.95,
  maxWidthBins: 70,
};

function taSignal(overrides: Partial<TaSignal> = {}): TaSignal {
  return {
    percentB: 0.5,
    supertrendDirection: "up",
    supportPrice: 90,
    brokenSupport: false,
    atSupport: false,
    athProximity: null,
    extendedTop: false,
    ...overrides,
  };
}

function plan(overrides: Partial<Parameters<typeof resolveSupportRangePlan>[0]> = {}) {
  return resolveSupportRangePlan({
    activeBinId: 5000,
    binStep: 200,
    currentPrice: 100,
    support: null,
    taSignal: null,
    config: BASE_CONFIG,
    ...overrides,
  });
}

function planOrThrow(overrides: Partial<Parameters<typeof resolveSupportRangePlan>[0]> = {}) {
  const result = plan(overrides);
  if (result === null) throw new Error("expected a feasible support-range plan");
  return result;
}

function binnedSupportPlan(): SupportRangePlan {
  return planOrThrow({ support: { level: 70, source: "daily-fib" } });
}

describe("support-range activation and width helpers", () => {
  it("requires both enabled and paper trading (paper-first guard)", () => {
    expect(supportRangeActive(true, true)).toBe(true);
    expect(supportRangeActive(false, true)).toBe(false);
    expect(supportRangeActive(true, false)).toBe(false);
    expect(supportRangeActive(undefined, true)).toBe(false);
  });

  it("caps inclusive width by the on-chain single-position cap and risk cap", () => {
    expect(supportRangeMaxWidthBins(200)).toBe(MAX_SINGLE_POSITION_WIDTH_BINS);
    expect(supportRangeMaxWidthBins(50)).toBe(51);
    expect(supportRangeMaxWidthBins(69)).toBe(70);
    expect(supportRangeMaxWidthBins(3)).toBe(4);
    expect(supportRangeMaxWidthBins(undefined)).toBe(1);
  });

  it("validates the inclusive width invariant with a 2-bin side minimum", () => {
    expect(supportRangeWidthOk(2, 2, 5)).toBe(true);
    expect(supportRangeWidthOk(2, 2, 4)).toBe(false);
    expect(supportRangeWidthOk(1, 3, 70)).toBe(false);
    expect(supportRangeWidthOk(3, 1, 70)).toBe(false);
    expect(supportRangeWidthOk(2.5, 2, 10)).toBe(false);
    expect(supportRangeWidthOk(20, 20, 41)).toBe(true);
    expect(supportRangeWidthOk(20, 20, 40)).toBe(false);
  });
});

describe("50:50 quote/base allocation target", () => {
  it("splits two-sided USD size exactly 50:50", () => {
    expect(TWO_SIDED_ENTRY_LEG_SPLIT_PCT).toBe(0.5);
    expect(splitTwoSidedEntryLegsUsd(100)).toEqual({ xUsd: 50, yUsd: 50 });
    expect(splitTwoSidedEntryLegsUsd(300)).toEqual({ xUsd: 150, yUsd: 150 });
    expect(splitTwoSidedEntryLegsUsd(101)).toEqual({ xUsd: 50.5, yUsd: 50.5 });
    expect(splitTwoSidedEntryLegsUsd(0)).toEqual({ xUsd: 0, yUsd: 0 });
    expect(splitTwoSidedEntryLegsUsd(-5)).toEqual({ xUsd: 0, yUsd: 0 });
    expect(splitTwoSidedEntryLegsUsd(Number.NaN)).toEqual({ xUsd: 0, yUsd: 0 });
  });

  it("records the same 50:50 target on the support-range plan", () => {
    const result = binnedSupportPlan();
    expect(result.allocation).toEqual({ basePct: 0.5, quotePct: 0.5 });
  });
});

describe("selectNearestCredibleSupport", () => {
  it("picks daily Fib support below current price", () => {
    const support = selectNearestCredibleSupport({
      currentPrice: 100,
      dailySignal: taSignal({ supportPrice: 90 }),
    });
    expect(support).not.toBeNull();
    expect(support!.level).toBe(90);
    expect(support!.source).toBe("daily-fib");
    expect(support!.dropPct).toBeCloseTo(0.1, 10);
  });

  it("ignores a broken daily support and fails closed to unknown", () => {
    expect(
      selectNearestCredibleSupport({
        currentPrice: 100,
        dailySignal: taSignal({ supportPrice: 90, brokenSupport: true }),
      }),
    ).toBeNull();
  });

  it("uses an up-direction Supertrend line below price and picks the nearest level", () => {
    const rising = Array.from({ length: 30 }, (_, i) => 100 + i);
    const highs = rising.map((v) => v + 0.5);
    const lows = rising.map((v) => v - 0.5);
    const state = computeSupertrendState(rising, highs, lows);
    expect(state).not.toBeNull();
    expect(state!.direction).toBe("up");
    const currentPrice = state!.value * 1.1;
    const support = selectNearestCredibleSupport({
      currentPrice,
      dailySignal: taSignal({ supportPrice: state!.value * 0.8 }),
      timeframes: [{ label: "1h", closes: rising, highs, lows }],
    });
    expect(support).not.toBeNull();
    expect(support!.source).toBe("supertrend-1h");
    expect(support!.level).toBeCloseTo(state!.value, 8);
  });

  it("ignores down-direction Supertrend lines", () => {
    const falling = Array.from({ length: 30 }, (_, i) => 200 - i);
    expect(
      selectNearestCredibleSupport({
        currentPrice: 170,
        dailySignal: null,
        timeframes: [{ label: "1h", closes: falling }],
      }),
    ).toBeNull();
  });

  it("returns null on unknown history, no candidates, or invalid current price", () => {
    expect(selectNearestCredibleSupport({ currentPrice: 100, dailySignal: null })).toBeNull();
    expect(
      selectNearestCredibleSupport({
        currentPrice: 100,
        dailySignal: taSignal({ supportPrice: null }),
      }),
    ).toBeNull();
    expect(
      selectNearestCredibleSupport({
        currentPrice: 100,
        dailySignal: taSignal({ supportPrice: 120 }),
      }),
    ).toBeNull();
    expect(
      selectNearestCredibleSupport({
        currentPrice: 0,
        dailySignal: taSignal({ supportPrice: 90 }),
      }),
    ).toBeNull();
  });
});

describe("extreme-peak TA predicate (fail-closed on unknown)", () => {
  it("recognises exhaustion top, overbought %B, and near-ATH extreme", () => {
    expect(isSupportRangeExtendedPeak(taSignal({ extendedTop: true }), 0.95)).toBe(true);
    expect(isSupportRangeExtendedPeak(taSignal({ percentB: 1.0 }), 0.95)).toBe(true);
    expect(isSupportRangeExtendedPeak(taSignal({ percentB: 1.2 }), 0.95)).toBe(true);
    expect(isSupportRangeExtendedPeak(taSignal({ athProximity: 0.95 }), 0.95)).toBe(true);
    expect(isSupportRangeExtendedPeak(taSignal({ athProximity: 0.99 }), 0.95)).toBe(true);
  });

  it("stays quiet on calm or unknown signals", () => {
    expect(isSupportRangeExtendedPeak(null, 0.95)).toBe(false);
    expect(isSupportRangeExtendedPeak(taSignal(), 0.95)).toBe(false);
    expect(isSupportRangeExtendedPeak(taSignal({ athProximity: 0.94 }), 0.95)).toBe(false);
    expect(isSupportRangeExtendedPeak(taSignal({ percentB: 0.99 }), 0.95)).toBe(false);
    expect(isSupportRangeExtendedPeak(taSignal({ percentB: Number.NaN }), 0.95)).toBe(false);
    expect(isSupportRangeExtendedPeak(taSignal({ athProximity: 0.99 }), Number.NaN)).toBe(false);
  });
});

describe("resolveSupportRangeTarget", () => {
  const target = (overrides: Partial<Parameters<typeof resolveSupportRangeTarget>[0]> = {}) =>
    resolveSupportRangeTarget({
      currentPrice: 100,
      support: null,
      taSignal: null,
      config: {
        defaultLowerPct: 0.5,
        extendedLowerPct: 0.7,
        athExtremeProximity: 0.95,
      },
      ...overrides,
    });

  it("unknown signals use the conservative configured default and never widen", () => {
    const result = target();
    expect(result).toEqual({
      targetLowerPct: 0.5,
      reason: "default",
      widened: false,
      extendedPeak: false,
      support: null,
    });
  });

  it("follows a credible support location shallower than the default", () => {
    const result = target({ support: { level: 65, source: "daily-fib" } });
    expect(result).not.toBeNull();
    expect(result!.targetLowerPct).toBeCloseTo(0.35, 10);
    expect(result!.reason).toBe("support");
    expect(result!.widened).toBe(false);
    expect(result!.support?.source).toBe("daily-fib");
  });

  it("widens to the support distance when support sits farther than the default", () => {
    const result = target({ support: { level: 40, source: "daily-fib" } });
    expect(result).not.toBeNull();
    expect(result!.targetLowerPct).toBeCloseTo(0.6, 10);
    expect(result!.reason).toBe("support-far-below");
    expect(result!.widened).toBe(true);
  });

  it("terminal boundary: support drop equal to default band records support-far-below without widening", () => {
    const result = target({ support: { level: 50, source: "daily-fib" } });
    expect(result).not.toBeNull();
    expect(result!.targetLowerPct).toBeCloseTo(0.5, 10);
    expect(result!.reason).toBe("support-far-below");
    expect(result!.widened).toBe(false);
    expect(result!.support?.level).toBe(50);
  });

  it("caps far-below support at the extended band", () => {
    const result = target({ support: { level: 20, source: "daily-fib" } });
    expect(result).not.toBeNull();
    expect(result!.targetLowerPct).toBeCloseTo(0.7, 10);
    expect(result!.reason).toBe("support-far-capped");
    expect(result!.widened).toBe(true);
    expect(result!.support?.level).toBe(20);
  });

  it("widens to the extended band on an extreme-peak TA signal even with shallow support", () => {
    const result = target({
      support: { level: 65, source: "daily-fib" },
      taSignal: taSignal({ extendedTop: true }),
    });
    expect(result).not.toBeNull();
    expect(result!.targetLowerPct).toBeCloseTo(0.7, 10);
    expect(result!.reason).toBe("extended-peak");
    expect(result!.extendedPeak).toBe(true);
    expect(result!.widened).toBe(true);
    expect(result!.support?.level).toBe(65);
  });

  it("near-ATH extreme widens to extended; unknown TA does not", () => {
    expect(target({ taSignal: taSignal({ athProximity: 0.96 }) })!.targetLowerPct).toBe(0.7);
    expect(target({ taSignal: taSignal({ athProximity: 0.5 }) })!.targetLowerPct).toBe(0.5);
  });

  it("fails closed on inverted/invalid config or invalid price/support", () => {
    expect(
      target({
        config: { defaultLowerPct: 0.5, extendedLowerPct: 0.4, athExtremeProximity: 0.95 },
      }),
    ).toBeNull();
    expect(
      target({
        config: { defaultLowerPct: 1.0, extendedLowerPct: 1.0, athExtremeProximity: 0.95 },
      }),
    ).toBeNull();
    expect(target({ currentPrice: 0 })).toBeNull();
    expect(target({ support: { level: 150, source: "daily-fib" } })!.reason).toBe("default");
    expect(target({ support: { level: -1, source: "daily-fib" } })!.reason).toBe("default");
  });
});

describe("resolveSupportRangePlan bin math and caps", () => {
  it("aligns to integer bins with the lower bin price at/below support", () => {
    const result = binnedSupportPlan();
    const step = 1.02;
    const supportDrop = 1 - 70 / 100;
    const expectedLowerBins = Math.ceil(-Math.log(1 - supportDrop) / Math.log(step));
    const expectedUpperBins = Math.ceil(Math.log(1.05) / Math.log(step));
    expect(result.lowerBins).toBe(expectedLowerBins);
    expect(result.upperBins).toBe(expectedUpperBins);
    expect(result.lowerBinId).toBe(5000 - expectedLowerBins);
    expect(result.upperBinId).toBe(5000 + expectedUpperBins);
    expect(Number.isInteger(result.lowerBinId)).toBe(true);
    expect(Number.isInteger(result.upperBinId)).toBe(true);
    expect(result.lowerBinId).toBeLessThanOrEqual(5000 - SUPPORT_RANGE_MIN_SIDE_BINS);
    expect(result.upperBinId).toBeGreaterThanOrEqual(5000 + SUPPORT_RANGE_MIN_SIDE_BINS);
    // Bin price at lower bound = P * step^-lowerBins, at/below support.
    expect(100 * Math.pow(step, -result.lowerBins)).toBeLessThanOrEqual(70 + 1e-9);
    expect(100 * Math.pow(step, result.lowerBins - 1)).toBeGreaterThan(70);
    expect(result.supportLevel).toBe(70);
    expect(result.supportSource).toBe("daily-fib");
    expect(result.reason).toBe("support");
    expect(result.widthClamped).toBe(false);
    expect(result.widthBins).toBe(result.upperBinId - result.lowerBinId + 1);
    expect(result.actualLowerDropPct).toBeCloseTo(1 - Math.pow(step, -result.lowerBins), 12);
    expect(result.actualUpperRisePct).toBeCloseTo(Math.pow(step, result.upperBins) - 1, 12);
  });

  it("falls back to configured -50% when support is unknown and stays un-widened", () => {
    const result = planOrThrow();
    expect(result.reason).toBe("default");
    expect(result.widened).toBe(false);
    expect(result.targetLowerPct).toBe(0.5);
    expect(result.supportLevel).toBeNull();
    expect(result.supportSource).toBeNull();
    const expectedLowerBins = Math.ceil(-Math.log(0.5) / Math.log(1.02));
    expect(result.lowerBins).toBe(expectedLowerBins);
    expect(result.actualLowerDropPct).toBeGreaterThanOrEqual(0.5);
  });

  it("widens toward -70% on extended peak and caps support far below at -70%", () => {
    const peak = planOrThrow({
      support: { level: 70, source: "daily-fib" },
      taSignal: taSignal({ extendedTop: true }),
    });
    expect(peak.reason).toBe("extended-peak");
    expect(peak.extendedPeak).toBe(true);
    expect(peak.widened).toBe(true);
    expect(peak.targetLowerPct).toBe(0.7);
    expect(peak.lowerBins).toBe(Math.ceil(-Math.log(0.3) / Math.log(1.02)));
    expect(peak.actualLowerDropPct).toBeGreaterThanOrEqual(0.7);
    expect(peak.widthBins).toBeLessThanOrEqual(70);

    const far = planOrThrow({ support: { level: 20, source: "daily-fib" } });
    expect(far.reason).toBe("support-far-capped");
    expect(far.targetLowerPct).toBe(0.7);
    expect(far.supportLevel).toBe(20);
  });

  it("enforces the active-bin margin even with a zero upper pct", () => {
    const result = planOrThrow({
      config: { ...BASE_CONFIG, upperPct: 0 },
    });
    expect(result.upperBins).toBe(SUPPORT_RANGE_MIN_SIDE_BINS);
    expect(result.upperBinId).toBe(5000 + SUPPORT_RANGE_MIN_SIDE_BINS);
  });

  it("clamps oversized bands to the width cap and records widthClamped", () => {
    // Fine binStep 20 needs hundreds of bins for -50%; cap wins.
    const capped = planOrThrow({ binStep: 20, config: { ...BASE_CONFIG, maxWidthBins: 70 } });
    expect(capped.widthClamped).toBe(true);
    expect(capped.widthBins).toBe(70);
    expect(capped.widthBins).toBeLessThanOrEqual(70);
    expect(capped.lowerBins).toBeGreaterThanOrEqual(2);
    expect(capped.upperBins).toBeGreaterThanOrEqual(2);
    expect(capped.lowerBinId).toBe(5000 - capped.lowerBins);
    expect(capped.upperBinId).toBe(5000 + capped.upperBins);

    // Tight risk cap 12 with binStep 200: reduce upper first, then lower.
    const tight = planOrThrow({ config: { ...BASE_CONFIG, maxWidthBins: 12 } });
    expect(tight.widthClamped).toBe(true);
    expect(tight.upperBins).toBe(2);
    expect(tight.widthBins).toBe(12);
    expect(tight.lowerBins).toBe(9);
  });

  it("fails closed (null) on unusable inputs/config instead of guessing", () => {
    expect(plan({ activeBinId: 5000.5 })).toBeNull();
    expect(plan({ activeBinId: Number.NaN })).toBeNull();
    expect(plan({ binStep: 0 })).toBeNull();
    expect(plan({ binStep: 20_000 })).toBeNull();
    expect(plan({ currentPrice: 0 })).toBeNull();
    expect(plan({ currentPrice: Number.NaN })).toBeNull();
    expect(plan({ config: { ...BASE_CONFIG, upperPct: 0.6 } })).toBeNull();
    expect(plan({ config: { ...BASE_CONFIG, upperPct: -0.01 } })).toBeNull();
    expect(plan({ config: { ...BASE_CONFIG, maxWidthBins: 4 } })).toBeNull();
    expect(plan({ config: { ...BASE_CONFIG, maxWidthBins: Number.NaN } })).toBeNull();
    expect(plan({ config: { ...BASE_CONFIG, extendedLowerPct: 0.4 } })).toBeNull();
  });

  it("accepts only usable decision bounds relative to the current active bin", () => {
    const result = binnedSupportPlan();
    expect(supportRangeBoundsUsable(result, 5000, 70)).toBe(true);
    expect(supportRangeBoundsUsable(result, 5000, result.widthBins - 1)).toBe(false);
    expect(supportRangeBoundsUsable(null, 5000, 70)).toBe(false);
    expect(supportRangeBoundsUsable({ lowerBinId: 4999, upperBinId: 5005 }, 5000, 70)).toBe(false);
    expect(supportRangeBoundsUsable({ lowerBinId: 4990, upperBinId: 5001 }, 5000, 70)).toBe(false);
    expect(supportRangeBoundsUsable({ lowerBinId: 4990.5, upperBinId: 5005 }, 5000, 70)).toBe(
      false,
    );
    expect(supportRangeBoundsUsable(result, 5000.1, 70)).toBe(false);
  });
});

describe("support-range metadata persistence + lifecycle exits", () => {
  const result = binnedSupportPlan();
  const meta = buildSupportRangeEntryMeta(result, 100, 1_000);
  const roundTrip = parseSupportRangeEntryMeta(serializeSupportRangeEntryMeta(meta));

  it("round-trips metadata and exposes the position-scoped key", () => {
    expect(supportRangeMetaKey("paper-pos-1")).toBe("support_range:paper-pos-1");
    expect(roundTrip).not.toBeNull();
    expect(roundTrip).toEqual(meta);
  });

  it("accepts an upper rise above 100% on coarse binStep metadata (e.g. 1.25)", () => {
    const highStepPlan = planOrThrow({
      binStep: 5_000,
      config: { ...BASE_CONFIG, upperPct: 0 },
    });
    expect(highStepPlan.actualUpperRisePct).toBeCloseTo(1.25, 10);
    const highMeta = buildSupportRangeEntryMeta(highStepPlan, 100, 1_000);
    const parsed = parseSupportRangeEntryMeta(serializeSupportRangeEntryMeta(highMeta));
    expect(parsed).not.toBeNull();
    expect(parsed!.actualUpperRisePct).toBeCloseTo(1.25, 10);
    expect(parsed!.actualLowerDropPct).toBeLessThan(1);
    expect(
      parseSupportRangeEntryMeta(JSON.stringify({ ...highMeta, actualUpperRisePct: 0 })),
    ).toBeNull();
    expect(
      parseSupportRangeEntryMeta(JSON.stringify({ ...highMeta, actualUpperRisePct: -0.1 })),
    ).toBeNull();
    expect(
      parseSupportRangeEntryMeta(JSON.stringify({ ...highMeta, actualLowerDropPct: 1.25 })),
    ).toBeNull();
  });

  it("rejects malformed/incomplete metadata fail-closed", () => {
    expect(parseSupportRangeEntryMeta(null)).toBeNull();
    expect(parseSupportRangeEntryMeta("")).toBeNull();
    expect(parseSupportRangeEntryMeta("not-json")).toBeNull();
    expect(parseSupportRangeEntryMeta("[]")).toBeNull();
    expect(parseSupportRangeEntryMeta("null")).toBeNull();
    expect(parseSupportRangeEntryMeta(JSON.stringify({ ...meta, reason: "made-up" }))).toBeNull();
    expect(parseSupportRangeEntryMeta(JSON.stringify({ ...meta, entryPriceUsd: 0 }))).toBeNull();
    expect(parseSupportRangeEntryMeta(JSON.stringify({ ...meta, widthBins: 4 }))).toBeNull();
    expect(parseSupportRangeEntryMeta(JSON.stringify({ ...meta, supportLevel: -5 }))).toBeNull();
    expect(parseSupportRangeEntryMeta(JSON.stringify({ ...meta, supportSource: 42 }))).toBeNull();
    expect(parseSupportRangeEntryMeta(JSON.stringify({ ...meta, widened: "yes" }))).toBeNull();
    expect(
      parseSupportRangeEntryMeta(
        JSON.stringify({ ...meta, allocation: { basePct: 0.6, quotePct: 0.6 } }),
      ),
    ).toBeNull();
    expect(parseSupportRangeEntryMeta(JSON.stringify({ ...meta, allocation: null }))).toBeNull();
  });

  const baseFacts = {
    enabled: true,
    meta,
    positionTimestampMs: 1_000,
    currentPrice: 90,
    nowMs: 2_000,
    invalidationStopPct: 0.08,
    maxHoldMs: 0,
  };

  it("keeps a healthy support-range position (no exit)", () => {
    const verdict = evaluateSupportRangeLifecycleExit(baseFacts);
    expect(verdict.exit).toBe(false);
    expect(verdict.reason).toBeNull();
    expect(verdict.reasoning).toBeNull();
  });

  it("exits on support invalidation only when price falls past support × (1 - stop)", () => {
    const support = meta.supportLevel!;
    const boundaryPrice = support * (1 - 0.08);
    expect(
      evaluateSupportRangeLifecycleExit({ ...baseFacts, currentPrice: boundaryPrice }).exit,
    ).toBe(false);
    const verdict = evaluateSupportRangeLifecycleExit({
      ...baseFacts,
      currentPrice: boundaryPrice - 0.01,
    });
    expect(verdict.exit).toBe(true);
    expect(verdict.reason).toBe("support-invalidated");
    expect(verdict.reasoning).toContain("[support-range-invalidation]");
    expect(verdict.reasoning).toContain("support");
  });

  it("timeboxes once age reaches maxHoldMs and invalidation takes precedence", () => {
    const timed = evaluateSupportRangeLifecycleExit({
      ...baseFacts,
      positionTimestampMs: 1_000,
      nowMs: 3_000,
      maxHoldMs: 2_000,
      currentPrice: 95,
    });
    expect(timed.exit).toBe(true);
    expect(timed.reason).toBe("timebox");
    expect(timed.reasoning).toContain("[support-range-timebox]");
    expect(
      evaluateSupportRangeLifecycleExit({
        ...baseFacts,
        positionTimestampMs: 1_000,
        nowMs: 2_999,
        maxHoldMs: 2_000,
        currentPrice: 95,
      }).exit,
    ).toBe(false);
    const both = evaluateSupportRangeLifecycleExit({
      ...baseFacts,
      positionTimestampMs: 1_000,
      nowMs: 3_000,
      maxHoldMs: 2_000,
      currentPrice: 10,
    });
    expect(both.reason).toBe("support-invalidated");
  });

  it("timeboxes on age even when the current price mark is 0 or NaN (timebox is age-based)", () => {
    for (const currentPrice of [0, Number.NaN]) {
      const verdict = evaluateSupportRangeLifecycleExit({
        ...baseFacts,
        currentPrice,
        positionTimestampMs: 1_000,
        nowMs: 3_000,
        maxHoldMs: 2_000,
      });
      expect(verdict.exit).toBe(true);
      expect(verdict.reason).toBe("timebox");
      expect(verdict.reasoning).toContain("[support-range-timebox]");
    }
    const underTimebox = evaluateSupportRangeLifecycleExit({
      ...baseFacts,
      currentPrice: 0,
      positionTimestampMs: 1_000,
      nowMs: 2_999,
      maxHoldMs: 2_000,
    });
    expect(underTimebox.exit).toBe(false);
    // Non-positive/NaN mark never fakes a support invalidation without timebox.
    expect(
      evaluateSupportRangeLifecycleExit({
        ...baseFacts,
        currentPrice: 0,
        maxHoldMs: 0,
      }).exit,
    ).toBe(false);
    expect(
      evaluateSupportRangeLifecycleExit({
        ...baseFacts,
        currentPrice: Number.NaN,
        maxHoldMs: 0,
      }).exit,
    ).toBe(false);
  });

  it("fails closed when disabled, unanchored, or inputs are unusable", () => {
    expect(evaluateSupportRangeLifecycleExit({ ...baseFacts, enabled: false }).exit).toBe(false);
    expect(evaluateSupportRangeLifecycleExit({ ...baseFacts, meta: null }).exit).toBe(false);
    expect(evaluateSupportRangeLifecycleExit({ ...baseFacts, currentPrice: 0 }).exit).toBe(false);
    expect(evaluateSupportRangeLifecycleExit({ ...baseFacts, nowMs: 0 }).exit).toBe(false);
    expect(
      evaluateSupportRangeLifecycleExit({
        ...baseFacts,
        currentPrice: 1,
        invalidationStopPct: 0,
      }).exit,
    ).toBe(false);
    const noAnchor = parseSupportRangeEntryMeta(
      serializeSupportRangeEntryMeta({ ...meta, supportLevel: null, supportSource: null }),
    )!;
    expect(noAnchor.supportLevel).toBeNull();
    expect(
      evaluateSupportRangeLifecycleExit({ ...baseFacts, meta: noAnchor, currentPrice: 1 }).exit,
    ).toBe(false);
  });
});
