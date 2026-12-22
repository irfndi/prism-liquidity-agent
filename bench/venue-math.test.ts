import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { VENUE_CAPABILITIES } from "../engine/venue.js";
import type { VenueId } from "../engine/venue.js";
import {
  alignTickRange,
  constantProductLpShare,
  isTickInRange,
  priceFromTick,
  rebalanceAllowedForVenue,
  tickFromPrice,
  validateTickRange,
} from "../engine/venue-math.js";

const NUM_RUNS = 200;

function unknownVenueId(): VenueId {
  // SAFETY: deliberate runtime-invalid id; the cast is confined to this test
  // helper to verify capability lookups fail closed outside the VenueId union.
  return "unknown-venue" as VenueId;
}

describe("constant-product LP share", () => {
  it("returns the proportion and clamps lpAmount above supply to 1", () => {
    expect(constantProductLpShare({ lpAmountAtomic: 25n, lpSupplyAtomic: 100n })).toBe(0.25);
    expect(constantProductLpShare({ lpAmountAtomic: 100n, lpSupplyAtomic: 100n })).toBe(1);
    expect(constantProductLpShare({ lpAmountAtomic: 150n, lpSupplyAtomic: 100n })).toBe(1);
  });

  it("fails closed on zero or negative amounts and supply", () => {
    expect(constantProductLpShare({ lpAmountAtomic: 0n, lpSupplyAtomic: 100n })).toBeNull();
    expect(constantProductLpShare({ lpAmountAtomic: -1n, lpSupplyAtomic: 100n })).toBeNull();
    expect(constantProductLpShare({ lpAmountAtomic: 50n, lpSupplyAtomic: 0n })).toBeNull();
    expect(constantProductLpShare({ lpAmountAtomic: 50n, lpSupplyAtomic: -10n })).toBeNull();
    expect(constantProductLpShare({ lpAmountAtomic: 0n, lpSupplyAtomic: 0n })).toBeNull();
  });

  it("stays finite on huge bigints without overflowing to NaN/null", () => {
    const huge = 10n ** 400n;
    const share = constantProductLpShare({ lpAmountAtomic: huge, lpSupplyAtomic: huge * 2n });
    expect(share).not.toBeNull();
    expect(share).toBeCloseTo(0.5, 12);
  });

  it("preserves significant precision for very large and very small bigint ratios", () => {
    const medium = constantProductLpShare({
      lpAmountAtomic: 10n ** 155n,
      lpSupplyAtomic: 10n ** 309n,
    });
    expect(medium).not.toBeNull();
    if (medium === null) return;
    expect(medium / 1e-154).toBeCloseTo(1, 12);

    const tiny = constantProductLpShare({
      lpAmountAtomic: 1n,
      lpSupplyAtomic: 10n ** 309n,
    });
    expect(tiny).not.toBeNull();
    if (tiny === null) return;
    expect(tiny).toBeGreaterThan(0);
    expect(tiny / 10 ** -309).toBeCloseTo(1, 5);
  });

  it("property: share is always in [0, 1] or null with clamping", async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 36n }),
        fc.bigInt({ min: 0n, max: 10n ** 36n }),
        (lpAmountAtomic, lpSupplyAtomic) => {
          const share = constantProductLpShare({ lpAmountAtomic, lpSupplyAtomic });
          if (lpAmountAtomic === 0n || lpSupplyAtomic === 0n) {
            expect(share).toBeNull();
            return;
          }
          expect(share).not.toBeNull();
          if (share === null) return;
          expect(share).toBeGreaterThanOrEqual(0);
          expect(share).toBeLessThanOrEqual(1);
          if (lpAmountAtomic >= lpSupplyAtomic) {
            expect(share).toBe(1);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("tick price conversion", () => {
  it("computes 1.0001^tick and rejects invalid or out-of-range ticks", () => {
    expect(priceFromTick(0)).toBe(1);
    expect(priceFromTick(1)).toBeCloseTo(1.0001, 12);
    expect(priceFromTick(-1)).toBeCloseTo(1 / 1.0001, 12);
    const upper = priceFromTick(1_000_000);
    const lower = priceFromTick(-1_000_000);
    expect(upper).not.toBeNull();
    expect(lower).not.toBeNull();
    if (upper !== null) {
      expect(Number.isFinite(upper)).toBe(true);
      expect(upper).toBeGreaterThan(0);
    }
    if (lower !== null) {
      expect(Number.isFinite(lower)).toBe(true);
      expect(lower).toBeGreaterThan(0);
    }
    expect(priceFromTick(1_000_001)).toBeNull();
    expect(priceFromTick(-1_000_001)).toBeNull();
    expect(priceFromTick(0.5)).toBeNull();
    expect(priceFromTick(Number.NaN)).toBeNull();
    expect(priceFromTick(Number.POSITIVE_INFINITY)).toBeNull();
    expect(priceFromTick(Number.NEGATIVE_INFINITY)).toBeNull();
  });

  it("recovers ticks from positive prices and rejects non-positive or out-of-range prices", () => {
    expect(tickFromPrice(1)).toBe(0);
    expect(tickFromPrice(1.0001)).toBe(1);
    for (const tick of [-100_000, -1, 1, 100_000]) {
      const price = priceFromTick(tick);
      expect(price).not.toBeNull();
      if (price === null) continue;
      const roundTrip = tickFromPrice(price);
      expect(roundTrip).not.toBeNull();
      if (roundTrip === null) continue;
      expect(Math.abs(roundTrip - tick)).toBeLessThanOrEqual(1);
    }
    for (const price of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1e100,
      1e-100,
    ]) {
      expect(tickFromPrice(price)).toBeNull();
    }
  });

  it("property: valid ticks round-trip within one tick", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: -1_000_000, max: 1_000_000 }), (tick) => {
        const price = priceFromTick(tick);
        expect(price).not.toBeNull();
        if (price === null) return;
        const roundTrip = tickFromPrice(price);
        expect(roundTrip).not.toBeNull();
        if (roundTrip === null) return;
        expect(Math.abs(roundTrip - tick)).toBeLessThanOrEqual(1);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("property: tickFromPrice yields null or an in-range integer for any positive price", async () => {
    await fc.assert(
      fc.property(
        fc.double({
          min: Number.MIN_VALUE,
          max: Number.MAX_VALUE,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        (price) => {
          const tick = tickFromPrice(price);
          if (tick === null) return;
          expect(Number.isInteger(tick)).toBe(true);
          expect(tick).toBeGreaterThanOrEqual(-1_000_000);
          expect(tick).toBeLessThanOrEqual(1_000_000);
        },
      ),
      { numRuns: NUM_RUNS },
    );
    await fc.assert(
      fc.property(fc.double({ min: -1e300, max: 0, noNaN: true }), (price) => {
        expect(tickFromPrice(price)).toBeNull();
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("tick range membership", () => {
  it("uses lower-inclusive upper-exclusive bounds", () => {
    expect(isTickInRange(-10, -10, 10)).toBe(true);
    expect(isTickInRange(0, -10, 10)).toBe(true);
    expect(isTickInRange(9, -10, 10)).toBe(true);
    expect(isTickInRange(10, -10, 10)).toBe(false);
    expect(isTickInRange(-11, -10, 10)).toBe(false);
  });

  it("rejects empty, inverted, fractional and non-finite inputs", () => {
    expect(isTickInRange(5, 5, 5)).toBe(false);
    expect(isTickInRange(5, 10, -10)).toBe(false);
    expect(isTickInRange(0.5, -10, 10)).toBe(false);
    expect(isTickInRange(0, -10.5, 10)).toBe(false);
    expect(isTickInRange(0, -10, 10.5)).toBe(false);
    expect(isTickInRange(Number.NaN, -10, 10)).toBe(false);
    expect(isTickInRange(0, Number.NEGATIVE_INFINITY, 10)).toBe(false);
    expect(isTickInRange(0, -10, Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("property: membership matches lower <= tick < upper", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -1_000, max: 1_000 }),
        fc.integer({ min: -1_000, max: 1_000 }),
        fc.integer({ min: -1_000, max: 1_000 }),
        (tick, lowerTick, upperTick) => {
          expect(isTickInRange(tick, lowerTick, upperTick)).toBe(
            lowerTick <= tick && tick < upperTick,
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("tick spacing rounding and alignment", () => {
  it("aligns lower down and upper up, expanding to at least one spacing", () => {
    expect(alignTickRange({ lowerTick: 13, upperTick: 27, tickSpacing: 10 })).toEqual({
      lowerTick: 10,
      upperTick: 30,
    });
    expect(alignTickRange({ lowerTick: -10, upperTick: 20, tickSpacing: 10 })).toEqual({
      lowerTick: -10,
      upperTick: 20,
    });
    expect(alignTickRange({ lowerTick: 11, upperTick: 19, tickSpacing: 10 })).toEqual({
      lowerTick: 10,
      upperTick: 20,
    });
    expect(alignTickRange({ lowerTick: 10, upperTick: 10, tickSpacing: 10 })).toEqual({
      lowerTick: 10,
      upperTick: 20,
    });
    expect(alignTickRange({ lowerTick: 0, upperTick: 0, tickSpacing: 10 })).toEqual({
      lowerTick: 0,
      upperTick: 10,
    });
    expect(alignTickRange({ lowerTick: -15, upperTick: -5, tickSpacing: 10 })).toEqual({
      lowerTick: -20,
      upperTick: 0,
    });
    expect(alignTickRange({ lowerTick: 5, upperTick: 9, tickSpacing: 1 })).toEqual({
      lowerTick: 5,
      upperTick: 9,
    });
  });

  it("checks optional bounds against the aligned range and rejects invalid inputs", () => {
    expect(
      alignTickRange({
        lowerTick: -95,
        upperTick: 95,
        tickSpacing: 10,
        minTick: -100,
        maxTick: 100,
      }),
    ).toEqual({ lowerTick: -100, upperTick: 100 });
    expect(
      alignTickRange({
        lowerTick: -95,
        upperTick: 95,
        tickSpacing: 10,
        maxTick: 95,
      }),
    ).toBeNull();
    expect(
      alignTickRange({
        lowerTick: -95,
        upperTick: 95,
        tickSpacing: 10,
        minTick: -90,
      }),
    ).toBeNull();
    expect(alignTickRange({ lowerTick: 20, upperTick: 10, tickSpacing: 10 })).toBeNull();
    expect(alignTickRange({ lowerTick: 1.5, upperTick: 10, tickSpacing: 1 })).toBeNull();
    expect(alignTickRange({ lowerTick: 0, upperTick: 10, tickSpacing: 0 })).toBeNull();
    expect(alignTickRange({ lowerTick: 0, upperTick: 10, tickSpacing: 2.5 })).toBeNull();
    expect(
      alignTickRange({ lowerTick: 0, upperTick: 10, tickSpacing: 1, minTick: 0.5 }),
    ).toBeNull();
    expect(
      alignTickRange({
        lowerTick: 0,
        upperTick: 10,
        tickSpacing: 1,
        minTick: 10,
        maxTick: 0,
      }),
    ).toBeNull();
  });

  it("property: aligned ranges are valid spacing multiples containing the input", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -1_000_000, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 1, max: 1_000 }),
        (lowerTick, width, tickSpacing) => {
          const upperTick = lowerTick + width;
          const aligned = alignTickRange({ lowerTick, upperTick, tickSpacing });
          expect(aligned).not.toBeNull();
          if (aligned === null) return;
          expect(aligned.lowerTick).toBeLessThanOrEqual(lowerTick);
          expect(aligned.upperTick).toBeGreaterThanOrEqual(upperTick);
          expect(aligned.upperTick - aligned.lowerTick).toBeGreaterThanOrEqual(tickSpacing);
          expect(validateTickRange({ ...aligned, tickSpacing })).toEqual({ valid: true });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("venue range and capability helpers", () => {
  it("allows rebalance only for ranged venues with atomic rebalance", () => {
    for (const venue of VENUE_CAPABILITIES) {
      expect(rebalanceAllowedForVenue(venue.id)).toBe(venue.id === "meteora-dlmm");
    }
    expect(rebalanceAllowedForVenue(unknownVenueId())).toBe(false);
  });
});
