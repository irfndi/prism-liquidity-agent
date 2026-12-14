import { describe, expect, it } from "vitest";
import {
  assessTaSignal,
  computeSupertrendDirection,
  fibonacciSupportPrice,
  isTaEnterBlocked,
  isTaProfitLock,
  resolveTaEntryDip,
  TA_SIGNAL_MIN_POINTS,
  type TaEntryDipConfig,
} from "../engine/ta-signals.js";

function linear(start: number, step: number, n: number): number[] {
  return Array.from({ length: n }, (_, i) => start + i * step);
}

describe("computeSupertrendDirection", () => {
  it("reads a steady uptrend as up", () => {
    expect(computeSupertrendDirection(linear(100, 2, 40))).toBe("up");
  });

  it("reads a steady downtrend as down", () => {
    expect(computeSupertrendDirection(linear(200, -2, 40))).toBe("down");
  });

  it("flips down after a sharp reversal from an uptrend", () => {
    const closes = [...linear(100, 1.5, 35), ...linear(150, -8, 6)];
    expect(computeSupertrendDirection(closes)).toBe("down");
  });

  it("returns null below the warmup window", () => {
    expect(computeSupertrendDirection(linear(100, 1, 5))).toBeNull();
  });

  it("returns null on junk (NaN close)", () => {
    const closes = linear(100, 1, 40);
    closes[39] = Number.NaN;
    expect(computeSupertrendDirection(closes)).toBeNull();
  });

  it("stays finite and defined on a flat series", () => {
    expect(computeSupertrendDirection(linear(100, 0, 40))).not.toBeNull();
  });

  it("uses explicit highs/lows when supplied", () => {
    const closes = linear(100, 2, 40);
    const highs = closes.map((c) => c * 1.01);
    const lows = closes.map((c) => c * 0.99);
    expect(computeSupertrendDirection(closes, highs, lows)).toBe("up");
  });
});

describe("fibonacciSupportPrice", () => {
  it("picks the nearest retracement level at or below current price", () => {
    // Swing 50..100: levels 80.9 / 75 / 69.1 / 60.7. Current 68 -> 60.7.
    expect(fibonacciSupportPrice(100, 50, 68)).toBeCloseTo(60.7, 5);
  });

  it("holds the shallow level when price is just off the high", () => {
    expect(fibonacciSupportPrice(100, 50, 95)).toBeCloseTo(80.9, 5);
  });

  it("returns null when price sits below the deepest (0.786) level", () => {
    expect(fibonacciSupportPrice(100, 50, 55)).toBeNull();
    expect(fibonacciSupportPrice(100, 50, 49)).toBeNull();
  });

  it("returns null on a degenerate swing", () => {
    expect(fibonacciSupportPrice(100, 100, 100)).toBeNull();
    expect(fibonacciSupportPrice(90, 100, 95)).toBeNull();
  });
});

describe("assessTaSignal", () => {
  it("returns null below the minimum-points floor (cold start, fail-open)", () => {
    expect(assessTaSignal({ closes: linear(100, 1, TA_SIGNAL_MIN_POINTS - 1) })).toBeNull();
  });

  it("returns null on junk data", () => {
    const closes = linear(100, 1, 40);
    closes[10] = Number.NaN;
    expect(assessTaSignal({ closes })).toBeNull();
  });

  it("marks an extended top: above the upper band with Supertrend down", () => {
    // Wide-range downtrend with closes near the lows (realistic bear bars:
    // ATR large, so the ratcheted Supertrend upper band stays far above
    // price), then a violent bounce bar that closes above the Bollinger
    // upper band without crossing the Supertrend upper band.
    const closes = linear(200, -2.5, 40);
    const highs = closes.map((c) => c + 30);
    const lows = closes.map((c) => c - 2);
    closes.push(185);
    highs.push(215);
    lows.push(183);
    const signal = assessTaSignal({ closes, highs, lows });
    expect(signal).not.toBeNull();
    expect(signal!.percentB).toBeGreaterThanOrEqual(1);
    expect(signal!.supertrendDirection).toBe("down");
    expect(signal!.extendedTop).toBe(true);
  });

  it("marks broken support when price closes below the deepest fib level", () => {
    const closes = [...linear(180, -2, 35), 70];
    const signal = assessTaSignal({ closes });
    expect(signal).not.toBeNull();
    expect(signal!.brokenSupport).toBe(true);
    expect(signal!.atSupport).toBe(false);
  });

  it("marks broken support when a straight decline ends below the 0.786 level", () => {
    // Swing 85..120: deepest Fib level = 120 - 35*0.786 = 92.49; last close
    // 85 sits below it (and below the swing-low extension) -> broken.
    const signal = assessTaSignal({ closes: linear(120, -1, 36) });
    expect(signal).not.toBeNull();
    expect(signal!.brokenSupport).toBe(true);
    expect(signal!.atSupport).toBe(false);
  });

  it("marks at-support when price bounces to just above the deepest Fib level", () => {
    // Decline 120 -> 85, then a bounce recovering to 93.5: just above the
    // 92.49 deepest level, inside the 2% tolerance.
    const closes = [...linear(120, -1, 36), 88, 91, 93.5];
    const signal = assessTaSignal({ closes, ath: 120, athKnown: true });
    expect(signal).not.toBeNull();
    expect(signal!.brokenSupport).toBe(false);
    expect(signal!.atSupport).toBe(true);
    expect(signal!.supportPrice).toBeCloseTo(92.49, 4);
  });

  it("reports ATH proximity only when ATH is known", () => {
    const closes = linear(100, 1, 40); // ends at 139
    const known = assessTaSignal({ closes, ath: 140, athKnown: true });
    expect(known!.athProximity).toBeCloseTo(139 / 140, 5);
    const unknown = assessTaSignal({ closes });
    expect(unknown!.athProximity).toBeNull();
  });
});

describe("isTaEnterBlocked (Lean ta_enter_blocked twin)", () => {
  const base = {
    percentB: 0.5,
    supertrendDirection: "up" as const,
    supportPrice: 90,
    brokenSupport: false,
    atSupport: false,
    athProximity: null,
    extendedTop: false,
  };

  it("never blocks when disabled", () => {
    expect(isTaEnterBlocked(false, { ...base, extendedTop: true })).toBe(false);
  });

  it("never blocks on unknown signal (cold start)", () => {
    expect(isTaEnterBlocked(true, null)).toBe(false);
  });

  it("blocks the extended top", () => {
    expect(isTaEnterBlocked(true, { ...base, extendedTop: true })).toBe(true);
  });

  it("blocks broken support", () => {
    expect(isTaEnterBlocked(true, { ...base, brokenSupport: true })).toBe(true);
  });

  it("allows a calm mid-range pool", () => {
    expect(isTaEnterBlocked(true, base)).toBe(false);
  });
});

describe("isTaProfitLock", () => {
  const top = {
    percentB: 1.1,
    supertrendDirection: "down" as const,
    supportPrice: 90,
    brokenSupport: false,
    atSupport: false,
    athProximity: null,
    extendedTop: true,
  };

  it("locks profit at an extended top when the position is in profit", () => {
    expect(isTaProfitLock(top, 12.5)).toBe(true);
  });

  it("never forces a loss close (underwater stays with the loss rules)", () => {
    expect(isTaProfitLock(top, -3)).toBe(false);
    expect(isTaProfitLock(top, 0)).toBe(false);
  });

  it("does nothing mid-range", () => {
    expect(isTaProfitLock({ ...top, extendedTop: false }, 12.5)).toBe(false);
    expect(isTaProfitLock(null, 12.5)).toBe(false);
  });
});

describe("resolveTaEntryDip", () => {
  const cfg: TaEntryDipConfig = {
    limitProxyEnabled: true,
    limitDipPct: 0.03,
    maxTurnover: 0.1,
  };
  const atSupport = {
    percentB: 0.05,
    supertrendDirection: "down" as const,
    supportPrice: 97,
    brokenSupport: false,
    atSupport: true,
    athProximity: null,
    extendedTop: false,
  };

  it("places a limit-proxy dip (wholly below market, single-sided Y quote) at very low turnover", () => {
    const dip = resolveTaEntryDip({
      signal: { ...atSupport },
      currentPrice: 100,
      turnover: 0.02,
      binStep: 20,
      halfWidthBins: 20,
      config: cfg,
    });
    expect(dip).not.toBeNull();
    expect(dip!.kind).toBe("limit-proxy");
    expect(dip!.singleSided).toBe("y");
    expect(dip!.dipOffsetBins).toBeLessThan(-20);
  });

  it("falls back to a two-sided support-spot shift at normal turnover", () => {
    const dip = resolveTaEntryDip({
      signal: { ...atSupport },
      currentPrice: 100,
      turnover: 0.8,
      binStep: 20,
      halfWidthBins: 20,
      config: cfg,
    });
    expect(dip).not.toBeNull();
    expect(dip!.kind).toBe("support-spot");
    expect(dip!.singleSided).toBeNull();
    expect(dip!.dipOffsetBins).toBeGreaterThanOrEqual(-18);
    expect(dip!.dipOffsetBins).toBeLessThan(0);
  });

  it("never uses the proxy when turnover is unknown", () => {
    const dip = resolveTaEntryDip({
      signal: { ...atSupport },
      currentPrice: 100,
      turnover: null,
      binStep: 20,
      halfWidthBins: 20,
      config: cfg,
    });
    expect(dip!.kind).toBe("support-spot");
  });

  it("respects a disabled proxy toggle", () => {
    const dip = resolveTaEntryDip({
      signal: { ...atSupport },
      currentPrice: 100,
      turnover: 0.02,
      binStep: 20,
      halfWidthBins: 20,
      config: { ...cfg, limitProxyEnabled: false },
    });
    expect(dip!.kind).toBe("support-spot");
  });

  it("returns null away from support", () => {
    const dip = resolveTaEntryDip({
      signal: { ...atSupport, atSupport: false },
      currentPrice: 100,
      turnover: 0.02,
      binStep: 20,
      halfWidthBins: 20,
      config: cfg,
    });
    expect(dip).toBeNull();
  });
});
