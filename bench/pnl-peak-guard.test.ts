/**
 * Trailing-equity peak plausibility guard (2026-12-26 HELP/SOL incident).
 *
 * A $52.87 position latched `highest_value_usd = $78,750.28` (1,489× the
 * deposit) from one glitched mark and exited 4/4 cycles later via
 * `[trailing-stop] value dropped 99.9% from peak`. `advanceEquityPeak` now
 * refuses a single-step advance beyond 5× `max(priorPeak, depositedUsd)` and
 * never advances from a non-finite/non-positive observation, while legitimate
 * appreciation (including repeated 5× steps) still ratchets.
 */
import { describe, expect, it } from "vitest";
import { advanceEquityPeak, equityPeakSpike } from "../engine/pnl.js";

const DEPOSIT_USD = 52.87;
const LIVE_SPIKE_USD = 78_750.28;

function advance(
  highestValueUsd: number | null,
  depositedUsd: number,
  equityValueUsd: number,
  valueMarkKnown = true,
): number | null {
  return advanceEquityPeak({ highestValueUsd, depositedUsd, equityValueUsd, valueMarkKnown });
}

describe("advanceEquityPeak plausibility guard", () => {
  it("tracks normal single-step appreciation (+5%, +50%, +200%)", () => {
    expect(advance(DEPOSIT_USD, DEPOSIT_USD, DEPOSIT_USD * 1.05)).toBeCloseTo(
      DEPOSIT_USD * 1.05,
      6,
    );
    expect(advance(DEPOSIT_USD, DEPOSIT_USD, DEPOSIT_USD * 1.5)).toBeCloseTo(DEPOSIT_USD * 1.5, 6);
    expect(advance(DEPOSIT_USD, DEPOSIT_USD, DEPOSIT_USD * 3)).toBeCloseTo(DEPOSIT_USD * 3, 6);
  });

  it("refuses the live 1,489× spike and leaves the peak unpoisoned", () => {
    expect(advance(DEPOSIT_USD, DEPOSIT_USD, LIVE_SPIKE_USD)).toBe(DEPOSIT_USD);
    // A null peak (fresh row) stays null instead of latching the glitch.
    expect(advance(null, DEPOSIT_USD, LIVE_SPIKE_USD)).toBeNull();

    const spike = equityPeakSpike({
      highestValueUsd: DEPOSIT_USD,
      depositedUsd: DEPOSIT_USD,
      equityValueUsd: LIVE_SPIKE_USD,
      valueMarkKnown: true,
    });
    expect(spike).not.toBeNull();
    expect(spike?.priorPeakUsd).toBeCloseTo(DEPOSIT_USD, 6);
    expect(spike?.ceilingUsd).toBeCloseTo(DEPOSIT_USD * 5, 6);
    expect(spike?.observedEquityUsd).toBe(LIVE_SPIKE_USD);
  });

  it("accepts exactly the 5× ceiling and rejects anything above it", () => {
    expect(advance(100, 100, 500)).toBe(500);
    expect(advance(100, 100, 500.0001)).toBe(100);
  });

  it("anchors the ceiling at max(prior peak, deposit) and still ratchets 5× per step", () => {
    // A prior peak above the deposit is the baseline.
    expect(advance(400, 100, 2_000)).toBe(2_000);
    expect(advance(400, 100, 2_000.0001)).toBe(400);
    // A peak below the deposit uses the deposit as the baseline.
    expect(advance(40, 100, 500)).toBe(500);
    // Legitimate growth is delayed by the guard, never lost: each verified
    // step can advance another 5×.
    const first = advance(100, 100, 500);
    expect(first).toBe(500);
    expect(advance(first, 100, 2_500)).toBe(2_500);
  });

  it("never advances from a non-finite or non-positive observation", () => {
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
      expect(advance(60, 100, invalid)).toBe(60);
    }
  });

  it("never advances from an unknown mark", () => {
    expect(advance(60, 100, 1_000, false)).toBe(60);
  });

  it("skips the multiplier when the cost basis is unknown (no anchor)", () => {
    expect(advance(null, 0, 1_000)).toBe(1_000);
    expect(advance(null, Number.NaN, 1_000)).toBe(1_000);
  });

  it("does not report a spike for growth that is already below the prior peak", () => {
    expect(
      equityPeakSpike({
        highestValueUsd: 10_000,
        depositedUsd: 100,
        equityValueUsd: 120,
        valueMarkKnown: true,
      }),
    ).toBeNull();
    // Non-finite observations are unusable data, not a peak spike.
    expect(
      equityPeakSpike({
        highestValueUsd: 100,
        depositedUsd: 100,
        equityValueUsd: Number.NaN,
        valueMarkKnown: true,
      }),
    ).toBeNull();
  });
});
