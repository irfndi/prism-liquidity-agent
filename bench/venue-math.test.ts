import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { VENUE_CAPABILITIES } from "../engine/venue.js";
import type { VenueId } from "../engine/venue.js";
import type { VenueRange } from "../engine/venue-model.js";
import {
  alignTickRange,
  constantProductInvariantK,
  constantProductLpShare,
  isTickInRange,
  priceFromTick,
  rangeMatchesVenue,
  rebalanceAllowedForVenue,
  roundTickToSpacing,
  sqrtPriceX64ToNumber,
  tickFromPrice,
  validateTickRange,
  valueConstantProductLpPosition,
} from "../engine/venue-math.js";
import type { TickRangeValidation } from "../engine/venue-math.js";

const NUM_RUNS = 200;

function expectInvalid(result: TickRangeValidation): void {
  expect(result.valid).toBe(false);
  if (!result.valid) {
    expect(result.reason.length).toBeGreaterThan(0);
  }
}

function unknownVenueId(): VenueId {
  // SAFETY: deliberate runtime-invalid id; the cast is confined to this test
  // helper to verify capability lookups fail closed outside the VenueId union.
  return "unknown-venue" as VenueId;
}

function unknownVenueRange(): VenueRange {
  const kind: string = "unknown";
  // SAFETY: deliberate runtime-invalid range; the cast is confined to this test
  // helper to verify rangeMatchesVenue fails closed outside the VenueRange union.
  return { kind } as VenueRange;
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

describe("constant-product LP valuation", () => {
  it("values reserves by on-chain share, decimals and live USD prices", () => {
    const valuation = valueConstantProductLpPosition({
      lpAmountAtomic: 10n ** 18n,
      lpSupplyAtomic: 100n * 10n ** 18n,
      reserveXAtomic: 1_000n * 10n ** 6n,
      reserveYAtomic: 10n * 10n ** 9n,
      decimalsX: 6,
      decimalsY: 9,
      priceXUsd: 1,
      priceYUsd: 100,
    });
    expect(valuation).not.toBeNull();
    if (valuation === null) return;
    expect(valuation.share).toBeCloseTo(0.01, 12);
    // 1% of (1000 USDC + 10 SOL × $100) = $20.
    expect(valuation.valueUsd).toBeCloseTo(20, 10);
  });

  it("supports the full decimal range 0..18 and clamps over-supply LP amounts", () => {
    const valuation = valueConstantProductLpPosition({
      lpAmountAtomic: 2n,
      lpSupplyAtomic: 1n,
      reserveXAtomic: 5n,
      reserveYAtomic: 10n ** 18n,
      decimalsX: 0,
      decimalsY: 18,
      priceXUsd: 2,
      priceYUsd: 3,
    });
    expect(valuation).toEqual({ share: 1, valueUsd: 13 });
  });

  it("allows a zero reserve on one leg but rejects a zero-value position", () => {
    expect(
      valueConstantProductLpPosition({
        lpAmountAtomic: 1n,
        lpSupplyAtomic: 1n,
        reserveXAtomic: 0n,
        reserveYAtomic: 1_000n * 10n ** 6n,
        decimalsX: 6,
        decimalsY: 6,
        priceXUsd: 1,
        priceYUsd: 1,
      }),
    ).toEqual({ share: 1, valueUsd: 1_000 });
    expect(
      valueConstantProductLpPosition({
        lpAmountAtomic: 1n,
        lpSupplyAtomic: 1n,
        reserveXAtomic: 0n,
        reserveYAtomic: 0n,
        decimalsX: 6,
        decimalsY: 6,
        priceXUsd: 1,
        priceYUsd: 1,
      }),
    ).toBeNull();
  });

  it("fails closed on zero/negative supply, LP amount, reserves and dust share", () => {
    const base = {
      lpAmountAtomic: 10n ** 18n,
      lpSupplyAtomic: 10n ** 20n,
      reserveXAtomic: 1_000n * 10n ** 6n,
      reserveYAtomic: 10n * 10n ** 18n,
      decimalsX: 6,
      decimalsY: 9,
      priceXUsd: 1,
      priceYUsd: 100,
    };
    expect(valueConstantProductLpPosition({ ...base, lpAmountAtomic: 0n })).toBeNull();
    expect(valueConstantProductLpPosition({ ...base, lpAmountAtomic: -1n })).toBeNull();
    expect(valueConstantProductLpPosition({ ...base, lpSupplyAtomic: 0n })).toBeNull();
    expect(valueConstantProductLpPosition({ ...base, lpSupplyAtomic: -1n })).toBeNull();
    expect(valueConstantProductLpPosition({ ...base, reserveXAtomic: -1n })).toBeNull();
    expect(valueConstantProductLpPosition({ ...base, reserveYAtomic: -1n })).toBeNull();
    // A tiny but representable share stays finite/positive (never NaN or negative).
    const dust = valueConstantProductLpPosition({
      ...base,
      lpAmountAtomic: 1n,
      lpSupplyAtomic: 10n ** 100n,
    });
    expect(dust).not.toBeNull();
    if (dust === null) return;
    expect(dust.share).toBeGreaterThan(0);
    expect(dust.share).toBeLessThan(1e-90);
    expect(dust.valueUsd).toBeGreaterThan(0);
  });

  it("rejects invalid decimals and missing/non-positive/non-finite prices on either leg", () => {
    const base = {
      lpAmountAtomic: 10n ** 18n,
      lpSupplyAtomic: 10n ** 20n,
      reserveXAtomic: 1_000n * 10n ** 6n,
      reserveYAtomic: 10n * 10n ** 18n,
      decimalsX: 6,
      decimalsY: 9,
      priceXUsd: 1,
      priceYUsd: 100,
    };
    for (const decimals of [-1, 19, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(valueConstantProductLpPosition({ ...base, decimalsX: decimals })).toBeNull();
      expect(valueConstantProductLpPosition({ ...base, decimalsY: decimals })).toBeNull();
    }
    const badPrices: ReadonlyArray<number | null | undefined> = [
      null,
      undefined,
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    for (const price of badPrices) {
      expect(valueConstantProductLpPosition({ ...base, priceXUsd: price })).toBeNull();
      expect(valueConstantProductLpPosition({ ...base, priceYUsd: price })).toBeNull();
    }
  });

  it("fails closed when reserve or price magnitude overflows a finite number", () => {
    const base = {
      lpAmountAtomic: 1n,
      lpSupplyAtomic: 1n,
      reserveXAtomic: 10n ** 400n,
      reserveYAtomic: 10n ** 18n,
      decimalsX: 0,
      decimalsY: 9,
      priceXUsd: 1,
      priceYUsd: 100,
    };
    expect(valueConstantProductLpPosition(base)).toBeNull();
    expect(
      valueConstantProductLpPosition({
        ...base,
        reserveXAtomic: 10n ** 18n,
        decimalsX: 0,
        priceXUsd: 1e308,
        priceYUsd: 1e308,
      }),
    ).toBeNull();
  });

  it("property: valuation is null or finite and strictly positive with share in [0,1]", async () => {
    const inputArb = fc.record({
      lpAmountAtomic: fc.bigInt({ min: 1n, max: 10n ** 30n }),
      lpSupplyAtomic: fc.bigInt({ min: 1n, max: 10n ** 30n }),
      reserveXAtomic: fc.bigInt({ min: 0n, max: 10n ** 30n }),
      reserveYAtomic: fc.bigInt({ min: 0n, max: 10n ** 30n }),
      decimalsX: fc.integer({ min: 0, max: 18 }),
      decimalsY: fc.integer({ min: 0, max: 18 }),
      priceXUsd: fc.double({ min: 1e-6, max: 1e6, noNaN: true, noDefaultInfinity: true }),
      priceYUsd: fc.double({ min: 1e-6, max: 1e6, noNaN: true, noDefaultInfinity: true }),
    });
    await fc.assert(
      fc.property(inputArb, (input) => {
        const valuation = valueConstantProductLpPosition(input);
        if (valuation === null) {
          // Only a zero-value position (zero reserves or underflowed share) may fail.
          const zeroReserves = input.reserveXAtomic === 0n && input.reserveYAtomic === 0n;
          const zeroShare =
            constantProductLpShare({
              lpAmountAtomic: input.lpAmountAtomic,
              lpSupplyAtomic: input.lpSupplyAtomic,
            }) === 0;
          expect(zeroReserves || zeroShare).toBe(true);
          return;
        }
        expect(Number.isFinite(valuation.valueUsd)).toBe(true);
        expect(valuation.valueUsd).toBeGreaterThan(0);
        expect(valuation.share).toBeGreaterThanOrEqual(0);
        expect(valuation.share).toBeLessThanOrEqual(1);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("constant-product invariant", () => {
  it("multiplies non-negative reserves and rejects negatives", () => {
    expect(constantProductInvariantK(100n, 200n)).toBe(20_000n);
    expect(constantProductInvariantK(0n, 200n)).toBe(0n);
    expect(constantProductInvariantK(-1n, 200n)).toBeNull();
    expect(constantProductInvariantK(100n, -1n)).toBeNull();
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

describe("tick range validation", () => {
  it("accepts aligned ranges and optional inclusive bounds", () => {
    expect(validateTickRange({ lowerTick: -100, upperTick: 100, tickSpacing: 10 })).toEqual({
      valid: true,
    });
    expect(
      validateTickRange({
        lowerTick: -100,
        upperTick: 100,
        tickSpacing: 10,
        minTick: -100,
        maxTick: 100,
      }),
    ).toEqual({ valid: true });
    expect(validateTickRange({ lowerTick: 0, upperTick: 10, tickSpacing: 1 })).toEqual({
      valid: true,
    });
  });

  it("rejects invalid spacing, non-integers, inversion and misalignment", () => {
    for (const tickSpacing of [0, -10, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectInvalid(validateTickRange({ lowerTick: -10, upperTick: 10, tickSpacing }));
    }
    for (const badTick of [0.5, Number.NaN, Number.POSITIVE_INFINITY, 1e20]) {
      expectInvalid(validateTickRange({ lowerTick: badTick, upperTick: 10, tickSpacing: 1 }));
      expectInvalid(validateTickRange({ lowerTick: -10, upperTick: badTick, tickSpacing: 1 }));
    }
    expectInvalid(validateTickRange({ lowerTick: 10, upperTick: 10, tickSpacing: 10 }));
    expectInvalid(validateTickRange({ lowerTick: 20, upperTick: 10, tickSpacing: 10 }));
    expectInvalid(validateTickRange({ lowerTick: -15, upperTick: 100, tickSpacing: 10 }));
    expectInvalid(validateTickRange({ lowerTick: -100, upperTick: 95, tickSpacing: 10 }));
  });

  it("enforces optional min/max bounds inclusively and rejects malformed bounds", () => {
    expectInvalid(
      validateTickRange({ lowerTick: -110, upperTick: 100, tickSpacing: 10, minTick: -100 }),
    );
    expectInvalid(
      validateTickRange({ lowerTick: -100, upperTick: 110, tickSpacing: 10, maxTick: 100 }),
    );
    expectInvalid(
      validateTickRange({ lowerTick: -100, upperTick: 100, tickSpacing: 10, minTick: 0.5 }),
    );
    expectInvalid(
      validateTickRange({
        lowerTick: -100,
        upperTick: 100,
        tickSpacing: 10,
        minTick: 100,
        maxTick: -100,
      }),
    );
  });
});

describe("tick spacing rounding and alignment", () => {
  it("rounds ticks to the nearest spacing multiple", () => {
    expect(roundTickToSpacing(13, 10)).toBe(10);
    expect(roundTickToSpacing(17, 10)).toBe(20);
    expect(roundTickToSpacing(15, 10)).toBe(20);
    expect(roundTickToSpacing(-13, 10)).toBe(-10);
    expect(roundTickToSpacing(-17, 10)).toBe(-20);
    expect(Object.is(roundTickToSpacing(-1, 10), 0)).toBe(true);
    expect(roundTickToSpacing(1.5, 10)).toBeNull();
    expect(roundTickToSpacing(Number.NaN, 10)).toBeNull();
    expect(roundTickToSpacing(13, 0)).toBeNull();
    expect(roundTickToSpacing(13, -10)).toBeNull();
    expect(roundTickToSpacing(13, 2.5)).toBeNull();
    expect(roundTickToSpacing(13, Number.POSITIVE_INFINITY)).toBeNull();
    expect(roundTickToSpacing(1e20, 10)).toBeNull();
    expect(roundTickToSpacing(Number.MAX_SAFE_INTEGER, 2)).toBeNull();
    expect(roundTickToSpacing(6755399441055745, 3)).toBe(6755399441055744);
  });

  it("property: rounded ticks are spacing multiples within half a spacing", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -1_000_000, max: 1_000_000 }),
        fc.integer({ min: 1, max: 1_000 }),
        (tick, tickSpacing) => {
          const rounded = roundTickToSpacing(tick, tickSpacing);
          expect(rounded).not.toBeNull();
          if (rounded === null) return;
          expect(rounded % tickSpacing === 0).toBe(true);
          expect(Math.abs(rounded - tick)).toBeLessThanOrEqual(tickSpacing / 2);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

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

describe("sqrtPriceX64 conversion", () => {
  it("converts Q64.64 fixed point values to numbers", () => {
    expect(sqrtPriceX64ToNumber(0n)).toBe(0);
    expect(sqrtPriceX64ToNumber(1n << 64n)).toBe(1);
    expect(sqrtPriceX64ToNumber(1n << 63n)).toBe(0.5);
    expect(sqrtPriceX64ToNumber(3n << 64n)).toBe(3);
    expect(sqrtPriceX64ToNumber((1n << 64n) + (1n << 63n))).toBe(1.5);
    expect(sqrtPriceX64ToNumber((1n << 64n) - 1n)).toBeCloseTo(1, 12);
  });

  it("returns null for negative and overflowing values", () => {
    expect(sqrtPriceX64ToNumber(-1n)).toBeNull();
    expect(sqrtPriceX64ToNumber(-(1n << 64n))).toBeNull();
    expect(sqrtPriceX64ToNumber(1n << 3000n)).toBeNull();
  });

  it("property: non-negative representable values convert to finite non-negative numbers", async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 1n << 200n }), (sqrtPriceX64) => {
        const value = sqrtPriceX64ToNumber(sqrtPriceX64);
        expect(value).not.toBeNull();
        if (value === null) return;
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: NUM_RUNS },
    );
    await fc.assert(
      fc.property(fc.bigInt({ min: -(1n << 200n), max: -1n }), (sqrtPriceX64) => {
        expect(sqrtPriceX64ToNumber(sqrtPriceX64)).toBeNull();
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("venue range and capability helpers", () => {
  const expectedRangeKind: Readonly<Record<VenueId, VenueRange["kind"]>> = {
    "meteora-dlmm": "bins",
    "meteora-dlmm-pro": "ticks",
    "raydium-amm-v4": "none",
    "raydium-cpmm": "none",
    "raydium-clmm": "ticks",
    "orca-whirlpool": "ticks",
    "meteora-damm-v2": "none",
  };
  const binsRange: VenueRange = { kind: "bins", lowerBinId: -10, upperBinId: 10 };
  const ticksRange: VenueRange = { kind: "ticks", lowerTick: -100, upperTick: 100 };
  const noRange: VenueRange = { kind: "none" };
  const allRanges: ReadonlyArray<VenueRange> = [binsRange, ticksRange, noRange];

  it("matches each range kind only to its pricing model", () => {
    for (const venue of VENUE_CAPABILITIES) {
      for (const range of allRanges) {
        expect(rangeMatchesVenue(venue.id, range)).toBe(range.kind === expectedRangeKind[venue.id]);
      }
    }
    expect(rangeMatchesVenue("meteora-dlmm", binsRange)).toBe(true);
    expect(rangeMatchesVenue("raydium-clmm", ticksRange)).toBe(true);
    expect(rangeMatchesVenue("orca-whirlpool", ticksRange)).toBe(true);
    expect(rangeMatchesVenue("raydium-cpmm", noRange)).toBe(true);
  });

  it("fails closed on unknown venues and unknown range kinds", () => {
    for (const range of allRanges) {
      expect(rangeMatchesVenue(unknownVenueId(), range)).toBe(false);
    }
    for (const venue of VENUE_CAPABILITIES) {
      expect(rangeMatchesVenue(venue.id, unknownVenueRange())).toBe(false);
    }
  });

  it("allows rebalance only for ranged venues with atomic rebalance", () => {
    for (const venue of VENUE_CAPABILITIES) {
      expect(rebalanceAllowedForVenue(venue.id)).toBe(venue.id === "meteora-dlmm");
    }
    expect(rebalanceAllowedForVenue(unknownVenueId())).toBe(false);
  });
});
