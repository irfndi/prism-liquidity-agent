/**
 * Property tests for the entry-range / deposit-compatibility guard
 * (`engine/entry-range-guard.ts`).
 *
 * Field incident 2026-12-15: every runner/limit-proxy dip entry anchored its
 * range below market but forced a single-sided-X deposit. The tx landed, the
 * on-chain position was empty, and the ledger booked a phantom basis. The
 * guard exists to make that shape unbroadcastable, so its properties are about
 * closure — which side of the active bin a leg can actually fill — and about
 * the two functions agreeing, because the planners clamp against the
 * below-market fit predicate (now the Blood `entry-band` kernel; frozen
 * reference below) while the guard is what runs at execution time. If those
 * two drift by one bin, every planned dip band is rejected at runtime (or,
 * worse, accepted with no margin).
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  MAX_ENTRY_ACTIVE_BIN_SLIPPAGE_BINS,
  MIN_ENTRY_EMPTY_BIN_MARGIN,
  minDipOffsetBins,
} from "../engine/entry-range-guard.js";
import { resolveEntryRangeSupport } from "../engine/entry-range-guard-replay.js";
import { KNOWN_BIN_GEOMETRY } from "./fixtures/synthetic-universe.js";

const NUM_RUNS = 200;

/** Frozen below-market fit predicate the Blood `entry-band` kernel mirrors. */
function fitsBelowMarketBand(dipOffsetBins: number, halfWidthBins: number): boolean {
  if (!Number.isFinite(dipOffsetBins) || !Number.isFinite(halfWidthBins)) return false;
  return -dipOffsetBins - Math.floor(halfWidthBins) >= 1 + MIN_ENTRY_EMPTY_BIN_MARGIN;
}

const halfWidthArb = fc.integer({ min: 1, max: 60 });
const offsetArb = fc.integer({ min: -120, max: 5 });

function yBand(activeBinId: number, offset: number, halfWidth: number) {
  return {
    activeBinId,
    lowerBinId: activeBinId + offset - halfWidth,
    upperBinId: activeBinId + offset + halfWidth,
    depositXAtomic: 0n,
    depositYAtomic: 1_000_000n,
    forcedSide: "y" as const,
  };
}

describe("property: the planner's clamp agrees with the execution guard", () => {
  it("fitsBelowMarketBand is exactly the guard's verdict for a forced single-sided-Y dip band", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -500, max: 500 }),
        offsetArb,
        halfWidthArb,
        (active, offset, halfWidth) => {
          // Both sides are the same question asked in two places: "does this band
          // sit wholly below market with the empty-bin margin?" A one-bin drift
          // makes every planned dip band rejected at execution time — the exact
          // silent-drought shape this guard was introduced around.
          const plannedFits = fitsBelowMarketBand(offset, halfWidth);
          const guard = resolveEntryRangeSupport(yBand(active, offset, halfWidth));
          expect(guard.ok).toBe(plannedFits);
          if (guard.ok) {
            expect(guard.maxActiveBinSlippageBins).toBeGreaterThanOrEqual(1);
            expect(guard.maxActiveBinSlippageBins).toBeLessThanOrEqual(
              MAX_ENTRY_ACTIVE_BIN_SLIPPAGE_BINS,
            );
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("minDipOffsetBins is the shallowest offset the guard accepts, for every width", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 60 }), (halfWidth) => {
        const shallowest = minDipOffsetBins(halfWidth);
        expect(fitsBelowMarketBand(shallowest, halfWidth)).toBe(true);
        // One bin shallower must be refused: accepting it would leave the
        // tightest band sharing an edge with the active bin, so no active-bin
        // move can be tolerated and the entry fills partially or not at all.
        expect(fitsBelowMarketBand(shallowest + 1, halfWidth)).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: an accepted single-sided band is on the fillable side", () => {
  it("a forced single-sided-Y band never touches or crosses the active bin", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -500, max: 500 }),
        offsetArb,
        halfWidthArb,
        (active, offset, halfWidth) => {
          const guard = resolveEntryRangeSupport(yBand(active, offset, halfWidth));
          if (!guard.ok) return;
          // Bins BELOW the active bin hold token Y. An accepted Y band whose
          // upper bin reaches the active bin means no bin can take the deposit.
          expect(active + offset + halfWidth).toBeLessThan(active);
          expect(guard.maxActiveBinSlippageBins).toBeLessThanOrEqual(
            active - (active + offset + halfWidth) - 1,
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("an accepted forced single-sided-X band sits strictly above the active bin", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -500, max: 500 }),
        offsetArb,
        halfWidthArb,
        (active, offset, halfWidth) => {
          const guard = resolveEntryRangeSupport({
            activeBinId: active,
            lowerBinId: active + offset - halfWidth,
            upperBinId: active + offset + halfWidth,
            depositXAtomic: 1_000_000n,
            depositYAtomic: 0n,
            forcedSide: "x",
          });
          if (!guard.ok) return;
          // Bins ABOVE the active bin hold token X.
          expect(active + offset - halfWidth).toBeGreaterThan(active);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: illegal shapes and unusable inputs always fail closed", () => {
  it("rejects every non-integer bin geometry", async () => {
    await fc.assert(
      fc.property(
        // INTEGER base: adding a fraction to an arbitrary double can still land
        // on a whole number (0.5 + 0.5 = 1), which would silently exercise the
        // valid-whole-bin path instead of the fractional one.
        fc.integer({ min: -500, max: 500 }),
        // Halved so the offset is strictly inside (0, 0.5): `fc.double` can hand
        // back an exact integer, and (0, 0.5) can never make the sum integral.
        fc.double({ min: 0.0001, max: 1, noNaN: true }).map((raw) => raw / 2),
        (active, frac) => {
          expect(Number.isInteger(frac)).toBe(false);
          const band = yBand(0, -10, 5);
          // A fractional bin id is not a range DLMM can hold; accepting it
          // hands the SDK a fractional maxActiveBinSlippage after ceil().
          expect(resolveEntryRangeSupport({ ...band, activeBinId: active + frac }).ok).toBe(false);
          expect(resolveEntryRangeSupport({ ...band, lowerBinId: -20 + frac }).ok).toBe(false);
          expect(resolveEntryRangeSupport({ ...band, upperBinId: -10 + frac }).ok).toBe(false);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("rejects inverted ranges, zero deposits, negative amounts and mismatched forced sides", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 1, max: 40 }), (a, b) => {
        const inverted = {
          activeBinId: 0,
          lowerBinId: a,
          upperBinId: a - b,
          depositXAtomic: 1n,
          depositYAtomic: 1n,
        };
        expect(resolveEntryRangeSupport(inverted).ok).toBe(false);
        const empty = {
          activeBinId: 0,
          lowerBinId: -10,
          upperBinId: 10,
          depositXAtomic: 0n,
          depositYAtomic: 0n,
        };
        expect(resolveEntryRangeSupport(empty).ok).toBe(false);
        const negative = {
          activeBinId: 0,
          lowerBinId: -10,
          upperBinId: 10,
          depositXAtomic: -1n,
          depositYAtomic: 1n,
        };
        expect(resolveEntryRangeSupport(negative).ok).toBe(false);
        // A forced Y side carrying X is the 2026-12-15 shape: the SDK accepts
        // it, the range cannot fill it.
        const mismatched = {
          activeBinId: 0,
          lowerBinId: -20,
          upperBinId: -10,
          depositXAtomic: 1_000_000n,
          depositYAtomic: 0n,
          forcedSide: "y" as const,
        };
        expect(resolveEntryRangeSupport(mismatched).ok).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("known bin geometry: the slippage tolerance is capped at distance", () => {
  it("caps at the module maximum for a deep band and shrinks with the margin", () => {
    const { activeBinId, minBinId } = KNOWN_BIN_GEOMETRY;
    // A wide dip band inside the known geometry needs a slippage tolerance far
    // beyond the module cap; reporting the raw distance would hand the SDK a
    // slippage that lets the active bin move past the whole band.
    const wide = resolveEntryRangeSupport({
      activeBinId,
      lowerBinId: minBinId,
      upperBinId: -120,
      depositXAtomic: 0n,
      depositYAtomic: 1_000_000n,
      forcedSide: "y",
    });
    expect(wide.ok).toBe(true);
    if (wide.ok) expect(wide.maxActiveBinSlippageBins).toBe(MAX_ENTRY_ACTIVE_BIN_SLIPPAGE_BINS);

    // One bin from the active bin: no margin, no entry.
    const edge = resolveEntryRangeSupport({
      activeBinId,
      lowerBinId: -5,
      upperBinId: activeBinId - 1,
      depositXAtomic: 0n,
      depositYAtomic: 1_000_000n,
      forcedSide: "y",
    });
    expect(edge.ok).toBe(false);
  });
});
