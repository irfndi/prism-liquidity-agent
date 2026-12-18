import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  MAX_SINGLE_POSITION_WIDTH_BINS,
  MIN_ADAPTIVE_HALF_WIDTH_BINS,
  halfWidthForPriceCoveragePct,
  resolveRangeHalfWidth,
} from "../engine/strategy-service.js";

const NUM_RUNS = 200;

const argsArb = fc.record({
  binStep: fc.integer({ min: 1, max: 200 }),
  configuredBaseHalfWidth: fc.integer({ min: 0, max: 60 }),
  adaptiveEnabled: fc.boolean(),
  volatilityStddev: fc.double({ min: 0, max: 20, noNaN: true }),
  maxFullRangeBins: fc.integer({ min: 1, max: 200 }),
  minPriceCoveragePct: fc.double({ min: 0, max: 50, noNaN: true }),
});

/** Mirrors the documented hard cap: risk cap half, then the on-chain width cap. */
function halfCap(maxFullRangeBins: number): number {
  return Math.min(
    Math.max(1, Math.floor(maxFullRangeBins / 2)),
    Math.floor((MAX_SINGLE_POSITION_WIDTH_BINS - 1) / 2),
  );
}

describe("property: resolveRangeHalfWidth is always a usable, capped width", () => {
  it("returns an integer within [floor, halfCap] for any inputs", async () => {
    await fc.assert(
      fc.property(argsArb, (args) => {
        const width = resolveRangeHalfWidth(args);
        const cap = halfCap(args.maxFullRangeBins);
        expect(Number.isInteger(width)).toBe(true);
        expect(width).toBeGreaterThanOrEqual(1);
        expect(width).toBeGreaterThanOrEqual(Math.min(MIN_ADAPTIVE_HALF_WIDTH_BINS, cap));
        // Live incident 2026-09-14: width 151 failed InitializePosition with a
        // realloc error. No knob may ever produce more than the hard cap again.
        expect(width).toBeLessThanOrEqual(cap);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("honors the price-coverage floor whenever the cap leaves room for it", async () => {
    await fc.assert(
      fc.property(argsArb, (args) => {
        const width = resolveRangeHalfWidth(args);
        const cap = halfCap(args.maxFullRangeBins);
        const coverage = halfWidthForPriceCoveragePct(args.binStep, args.minPriceCoveragePct);
        if (coverage > 0) {
          expect(width).toBeGreaterThanOrEqual(Math.min(cap, coverage));
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("is monotone non-decreasing in measured volatility above the warmup point", async () => {
    const positiveVol = fc.double({ min: 1e-12, max: 20, noNaN: true });
    await fc.assert(
      fc.property(argsArb, positiveVol, positiveVol, (args, a, b) => {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const at = (volatilityStddev: number) =>
          resolveRangeHalfWidth({ ...args, volatilityStddev });
        if (args.adaptiveEnabled) {
          // Wider ranges in high-vol regimes, narrower in calm ones. The domain
          // excludes σ = 0: warmup deliberately returns the un-scaled baseline,
          // so the first measured value can legitimately narrow it (0.5×). That
          // discontinuity at the warmup boundary is pinned by the next test.
          expect(at(lo)).toBeLessThanOrEqual(at(hi));
        } else {
          // Static mode: volatility must not leak into the width at all.
          expect(at(lo)).toBe(at(hi));
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("pins the warmup discontinuity: σ = 0 is the bounded baseline, not a scaled width", async () => {
    await fc.assert(
      fc.property(argsArb, (args) => {
        const cap = halfCap(args.maxFullRangeBins);
        const baseline = resolveRangeHalfWidth({ ...args, volatilityStddev: 0 });
        const effectiveMin = Math.min(MIN_ADAPTIVE_HALF_WIDTH_BINS, cap);
        expect(baseline).toBeGreaterThanOrEqual(effectiveMin);
        expect(baseline).toBeLessThanOrEqual(cap);
        // Static mode and warmup agree: no adaptation without a measurement.
        expect(resolveRangeHalfWidth({ ...args, adaptiveEnabled: false })).toBe(baseline);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("never narrows below an explicit configured baseline when adaptation is off", async () => {
    await fc.assert(
      fc.property(argsArb, (args) => {
        // Calm-regime adaptation deliberately narrows below the baseline; the
        // baseline is only a floor in static mode.
        if (args.configuredBaseHalfWidth <= 0 || args.adaptiveEnabled) return;
        const cap = halfCap(args.maxFullRangeBins);
        expect(resolveRangeHalfWidth(args)).toBeGreaterThanOrEqual(
          Math.min(cap, args.configuredBaseHalfWidth),
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: halfWidthForPriceCoveragePct", () => {
  it("is zero for degenerate inputs and spans at least the requested price move otherwise", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -10, max: 200 }),
        fc.double({ min: -10, max: 100, noNaN: true }),
        (binStep, pct) => {
          const bins = halfWidthForPriceCoveragePct(binStep, pct);
          if (!(pct > 0) || binStep <= 0) {
            expect(bins).toBe(0);
            return;
          }
          expect(bins).toBeGreaterThanOrEqual(0);
          // One bin moves price by (1 + binStep/1e4); `bins` geometric steps
          // must cover (1 + pct/100) by construction of the ceil.
          const spanned = Math.pow(1 + binStep / 10_000, bins);
          expect(spanned).toBeGreaterThanOrEqual(1 + pct / 100 - 1e-9);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("is monotone in the requested coverage", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 200 }),
        fc.double({ min: 0, max: 50, noNaN: true }),
        fc.double({ min: 0, max: 50, noNaN: true }),
        (binStep, a, b) => {
          expect(halfWidthForPriceCoveragePct(binStep, Math.min(a, b))).toBeLessThanOrEqual(
            halfWidthForPriceCoveragePct(binStep, Math.max(a, b)),
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
