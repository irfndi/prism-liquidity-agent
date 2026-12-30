import { describe, expect, it } from "vitest";
import { pctToBps, usdFixed } from "../engine/capital-exit-guards.js";
import {
  replayStopLossBreached as stopLossBreached,
  replayTrailingDrawdownBreached as trailingDrawdownBreached,
} from "../scripts/blood/oracle-replay-capital-exit.js";
import { computeTrailingDrawdown, trailingEquityUsd } from "../engine/cycle/launch-helpers.js";

// Float references mirror the pre-integer guards in engine/risk-service.ts
// (checkStopLossGate) and engine/cycle/live-exit-evaluation.ts
// (checkTrailingStopExit through computeTrailingDrawdown).
function floatStopLoss(
  currentValueUsd: number,
  depositedUsd: number,
  stopLossPct: number,
): boolean {
  if (depositedUsd <= 0) return false;
  const lossPct = (currentValueUsd - depositedUsd) / depositedUsd;
  return lossPct < -stopLossPct;
}

function floatTrailingDrawdown(
  currentValueUsd: number,
  highestValueUsd: number | null,
  depositedUsd: number,
  trailingStopPct: number,
): boolean {
  const { drawdown } = computeTrailingDrawdown(currentValueUsd, highestValueUsd, depositedUsd);
  return drawdown > trailingStopPct;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fixed integer USD -> a JS double (split so large values keep 1e-12 resolution). */
function fixedToUsd(fixed: bigint): number {
  const negative = fixed < 0n;
  const abs = negative ? -fixed : fixed;
  const whole = abs / 1_000_000_000_000n;
  const fraction = abs % 1_000_000_000_000n;
  const value = Number(whole) + Number(fraction) / 1e12;
  return negative ? -value : value;
}

/**
 * Distance (in 1e-12-USD units) between the quantized loss and the quantized
 * threshold: `part × 10000 − bps × whole`, divided by 10000. Zero is exactly
 * on the threshold; ±1 fixed unit is the quantization grain.
 */
function thresholdDistanceUsdFixed(partFixed: bigint, wholeFixed: bigint, bps: bigint): number {
  const diff = partFixed * 10_000n - bps * wholeFixed;
  const abs = diff < 0n ? -diff : diff;
  return Number(abs) / 10_000;
}

const STOP_LOSS_THRESHOLDS = [0, 0.01, 0.05, 0.1, 0.15, 0.2, 0.25, 0.5, 0.75, 1] as const;
const TRAILING_THRESHOLDS = [0, 0.01, 0.05, 0.1, 0.15, 0.2, 0.25, 0.5, 0.75, 1] as const;

describe("F2 integer stop-loss guard", () => {
  it("matches the float guard across a seeded 6000-point boundary sweep", () => {
    const random = seededRandom(0xf2_5740);
    const scales = [1n, 10n, 1_000n, 1_000_000n, 1_000_000_000n, 1_000_000_000_000n] as const;
    let mismatches = 0;
    let maxMismatchDistance = 0;

    for (let i = 0; i < 6_000; i += 1) {
      const stopLossPct = STOP_LOSS_THRESHOLDS[i % STOP_LOSS_THRESHOLDS.length]!;
      const depositedUsd = 0.01 + random() * 20_000;
      const depositedFixed = usdFixed(depositedUsd)!;
      const stopBps = pctToBps(stopLossPct)!;
      // Exact quantized threshold, then a seeded offset around it (both sides,
      // from a single fixed unit up to a whole USD unit at the widest scale).
      const boundary = (depositedFixed * (10_000n - stopBps)) / 10_000n;
      const scale = scales[Math.floor(random() * scales.length)]!;
      const offset = BigInt(Math.floor(random() * 2_001) - 1_000);
      const currentValueUsd = fixedToUsd(boundary + offset * scale);

      const ts = stopLossBreached({ currentValueUsd, depositedUsd, stopLossPct });
      const float = floatStopLoss(currentValueUsd, depositedUsd, stopLossPct);
      if (ts !== float) {
        mismatches += 1;
        const currentFixed = usdFixed(currentValueUsd)!;
        const distance = thresholdDistanceUsdFixed(
          depositedFixed - currentFixed,
          depositedFixed,
          stopBps,
        );
        maxMismatchDistance = Math.max(maxMismatchDistance, distance);
        expect(distance).toBeLessThanOrEqual(2);
      }
    }

    // Mismatches are legal only inside the 1e-12 USD quantization grain; the
    // sweep's far points agree exactly.
    expect(maxMismatchDistance).toBeLessThanOrEqual(2);
    expect(mismatches).toBeLessThan(100);
  });

  it("matches the float guard on zero, negative, and missing inputs", () => {
    const cases: ReadonlyArray<readonly [number, number, number]> = [
      [0, 100, 0.15],
      [-10, 100, 0.15],
      [-10, 100, 1],
      [0, 100, 1],
      [100, 0, 0.15],
      [100, -5, 0.15],
      [100, 100, 0],
      [99.999999999, 100, 0.15],
      [85, 100, 0.15],
      [84.999999999999, 100, 0.15],
      [0, 0, 0.15],
      [-1, 0, 0.15],
    ];
    for (const [currentValueUsd, depositedUsd, stopLossPct] of cases) {
      expect(stopLossBreached({ currentValueUsd, depositedUsd, stopLossPct })).toBe(
        floatStopLoss(currentValueUsd, depositedUsd, stopLossPct),
      );
    }
  });

  it("is strict at the configured threshold and one fixed unit further trips", () => {
    expect(stopLossBreached({ currentValueUsd: 85, depositedUsd: 100, stopLossPct: 0.15 })).toBe(
      false,
    );
    expect(
      stopLossBreached({ currentValueUsd: 84.999999999999, depositedUsd: 100, stopLossPct: 0.15 }),
    ).toBe(true);
    expect(stopLossBreached({ currentValueUsd: 100, depositedUsd: 100, stopLossPct: 0 })).toBe(
      false,
    );
    expect(stopLossBreached({ currentValueUsd: 99.99, depositedUsd: 100, stopLossPct: 0 })).toBe(
      true,
    );
  });
});

describe("F3 integer trailing-drawdown guard", () => {
  it("matches the float guard across a seeded 6000-point boundary sweep", () => {
    const random = seededRandom(0xf3_dd00);
    const scales = [1n, 10n, 1_000n, 1_000_000n, 1_000_000_000n, 1_000_000_000_000n] as const;
    let mismatches = 0;
    let maxMismatchDistance = 0;

    for (let i = 0; i < 6_000; i += 1) {
      const trailingStopPct = TRAILING_THRESHOLDS[i % TRAILING_THRESHOLDS.length]!;
      // Half the peaks are persisted REAL values with full double precision,
      // half are cent-rounded marks read back from SQLite.
      const highestValueUsd =
        random() < 0.5
          ? Math.round((0.01 + random() * 20_000) * 100) / 100
          : 0.01 + random() * 20_000;
      const depositedUsd = 0.01 + random() * 20_000;
      const highestFixed = usdFixed(highestValueUsd)!;
      const trailingBps = pctToBps(trailingStopPct)!;
      const boundary = (highestFixed * (10_000n - trailingBps)) / 10_000n;
      const scale = scales[Math.floor(random() * scales.length)]!;
      const offset = BigInt(Math.floor(random() * 2_001) - 1_000);
      const currentValueUsd = fixedToUsd(boundary + offset * scale);

      const ts = trailingDrawdownBreached({
        currentValueUsd,
        highestValueUsd,
        depositedUsd,
        trailingStopPct,
      });
      const float = floatTrailingDrawdown(
        currentValueUsd,
        highestValueUsd,
        depositedUsd,
        trailingStopPct,
      );
      if (ts !== float) {
        mismatches += 1;
        const currentFixed = usdFixed(currentValueUsd)!;
        const distance = thresholdDistanceUsdFixed(
          highestFixed - currentFixed,
          highestFixed,
          trailingBps,
        );
        maxMismatchDistance = Math.max(maxMismatchDistance, distance);
        expect(distance).toBeLessThanOrEqual(2);
      }
    }

    expect(maxMismatchDistance).toBeLessThanOrEqual(2);
    expect(mismatches).toBeLessThan(100);
  });

  it("falls back to the deposit when the peak is missing and reads 0 for a non-positive peak", () => {
    const cases: ReadonlyArray<{
      readonly currentValueUsd: number;
      readonly highestValueUsd: number | null;
      readonly depositedUsd: number;
      readonly trailingStopPct: number;
    }> = [
      { currentValueUsd: 80, highestValueUsd: null, depositedUsd: 100, trailingStopPct: 0.1 },
      { currentValueUsd: 90, highestValueUsd: null, depositedUsd: 100, trailingStopPct: 0.1 },
      { currentValueUsd: 89.999, highestValueUsd: null, depositedUsd: 100, trailingStopPct: 0.1 },
      { currentValueUsd: 50, highestValueUsd: 0, depositedUsd: 100, trailingStopPct: 0.1 },
      { currentValueUsd: -5, highestValueUsd: -10, depositedUsd: 100, trailingStopPct: 0.1 },
      { currentValueUsd: 120, highestValueUsd: 110, depositedUsd: 100, trailingStopPct: 0.1 },
      { currentValueUsd: -20, highestValueUsd: 110, depositedUsd: 100, trailingStopPct: 0.1 },
      { currentValueUsd: 50, highestValueUsd: 100, depositedUsd: 100, trailingStopPct: 0 },
    ];
    for (const c of cases) {
      expect(trailingDrawdownBreached(c)).toBe(
        floatTrailingDrawdown(
          c.currentValueUsd,
          c.highestValueUsd,
          c.depositedUsd,
          c.trailingStopPct,
        ),
      );
    }
  });

  it("is strict at the configured threshold and one fixed unit further trips", () => {
    expect(
      trailingDrawdownBreached({
        currentValueUsd: 90,
        highestValueUsd: 100,
        depositedUsd: 100,
        trailingStopPct: 0.1,
      }),
    ).toBe(false);
    expect(
      trailingDrawdownBreached({
        currentValueUsd: 89.999999999999,
        highestValueUsd: 100,
        depositedUsd: 100,
        trailingStopPct: 0.1,
      }),
    ).toBe(true);
  });

  it("agrees on equity-stock marks built from persisted REAL peaks", () => {
    const random = seededRandom(0x3e_7000);
    for (let i = 0; i < 2_000; i += 1) {
      const depositedUsd = 0.5 + random() * 5_000;
      const highestValueUsd = Math.round(depositedUsd * (0.5 + random() * 2) * 1e6) / 1e6;
      const banked =
        random() < 0.5
          ? trailingEquityUsd({
              currentValueUsd: depositedUsd * (0.5 + random() * 1.5),
              cumulativeFeesClaimedUsd: random() * 20,
              cumulativeRewardsClaimedUsd: random() * 5,
              depositedUsd,
              entryAmountXUsd: depositedUsd / 2,
              entryAmountYUsd: depositedUsd / 2,
            })
          : depositedUsd * (0.5 + random() * 1.5);
      const trailingStopPct = TRAILING_THRESHOLDS[i % TRAILING_THRESHOLDS.length]!;
      const input = {
        currentValueUsd: banked,
        highestValueUsd,
        depositedUsd,
        trailingStopPct,
      };
      const currentFixed = usdFixed(banked)!;
      const highestFixed = usdFixed(highestValueUsd)!;
      const bps = pctToBps(trailingStopPct)!;
      const ts = trailingDrawdownBreached(input);
      const float = floatTrailingDrawdown(banked, highestValueUsd, depositedUsd, trailingStopPct);
      if (ts !== float) {
        expect(
          thresholdDistanceUsdFixed(highestFixed - currentFixed, highestFixed, bps),
        ).toBeLessThanOrEqual(2);
      }
    }
  });
});

describe("documented float-vs-integer differences", () => {
  it("refuses non-finite readings (the float guard can fire on -Infinity)", () => {
    expect(
      stopLossBreached({
        currentValueUsd: -Infinity,
        depositedUsd: 100,
        stopLossPct: 0.15,
      }),
    ).toBe(false);
    expect(floatStopLoss(-Infinity, 100, 0.15)).toBe(true);
    expect(
      trailingDrawdownBreached({
        currentValueUsd: Number.NaN,
        highestValueUsd: 100,
        depositedUsd: 100,
        trailingStopPct: 0.1,
      }),
    ).toBe(false);
    expect(
      stopLossBreached({
        currentValueUsd: 50,
        depositedUsd: Number.POSITIVE_INFINITY,
        stopLossPct: 0.15,
      }),
    ).toBe(false);
  });

  it("rounds the configured fraction to integer basis points at the boundary", () => {
    // 0.10005 rounds to 1001 bps (0.1001): a 10.007% drawdown is a float breach
    // but stays inside the rounded integer cap.
    const input = {
      currentValueUsd: 89.993,
      highestValueUsd: 100,
      depositedUsd: 100,
      trailingStopPct: 0.10005,
    };
    expect(floatTrailingDrawdown(89.993, 100, 100, 0.10005)).toBe(true);
    expect(trailingDrawdownBreached(input)).toBe(false);
    expect(pctToBps(0.10005)).toBe(1001n);
  });

  it("treats a sub-half-fixed-unit deposit as blind (quantizes to zero)", () => {
    // 1e-13 USD is below the 1e-12 USD grain; the float guard would read a full loss.
    expect(stopLossBreached({ currentValueUsd: 0, depositedUsd: 1e-13, stopLossPct: 0.15 })).toBe(
      false,
    );
    expect(floatStopLoss(0, 1e-13, 0.15)).toBe(true);
  });
});
