/**
 * Property/fuzz tests for the Runner Dip-Entry Lifecycle and the realized
 * time-in-range observation-window floor.
 *
 * Failure modes this suite catches (written before the assertions):
 *   1. `isProvablyUnfilledSingleSidedY` proves "unfilled" for a position that
 *      is NOT wholly above its range, was X-funded/two-sided/unknown-leg,
 *      booked any fees/rewards, holds live X (a fill converted Y→X), or is
 *      paper without never-in-range evidence.
 *   2. `planChaseUpRange` emits a band that touches/reaches the active bin,
 *      inverted bounds, non-symmetric width, or accepts dipOffset ≥ 0 /
 *      halfWidth < 1.
 *   3. `evaluateRunnerRelist` relists unfilled or below-range positions,
 *      dumps/holds in-range positions wrongly, or relists above range without
 *      an actionable leg (paper or live-forceable).
 *   4. The realized time-in-range / `[net-bleed]` age floors inflate above
 *      max(5×scan, 15m) on a large (12h) override, fail to honor an explicit
 *      0 override, or trust an observation window shorter than the floor.
 *   5. Numeric edge inputs (NaN/Infinity/non-integer/fractional/huge) crash a
 *      helper, leak NaN/overflow into a planned range, or wrongly prove a
 *      fill/exit.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  evaluateRunnerRelist,
  isProvablyUnfilledSingleSidedY,
  paperFillProvenByFees,
  planChaseUpRange,
  planRelistRange,
  planRunnerChaseUp,
  type RunnerRelistAction,
  type UnfilledSingleSidedFacts,
} from "../engine/runner-chase-relist.js";
import {
  DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS,
  resolveRealizedTimeInRangeMinTrackedMs,
  timeInRangeFractionFromStats,
} from "../engine/range-stats.js";
import {
  DEFAULT_NET_BLEED_MIN_AGE_MS,
  resolveNetBleedMinAgeMs,
} from "../engine/cycle/launch-helpers.js";

const SEED = 246813;
const NUM_RUNS = 400;

const nonNegativeAmountArb = fc.double({
  min: 0,
  max: 1_000_000,
  noNaN: true,
  noDefaultInfinity: true,
});
const nullableNonNegativeAmountArb = fc.oneof(fc.constant(null), nonNegativeAmountArb);
const nonNegativeBigIntArb = fc.bigInt({ min: 0n, max: 1_000_000_000_000_000_000n });
const signedBinArb = fc.integer({ min: -5000, max: 5000 });

const fillFactsArb = fc.record({
  entryX: nullableNonNegativeAmountArb,
  entryY: nullableNonNegativeAmountArb,
  fees: nonNegativeAmountArb,
  rewards: nonNegativeAmountArb,
  active: signedBinArb,
  upper: signedBinArb,
  paper: fc.boolean(),
  neverRange: fc.boolean(),
  liveX: nonNegativeBigIntArb,
  liveY: nonNegativeBigIntArb,
});

interface FillParams {
  readonly entryX: number | null;
  readonly entryY: number | null;
  readonly fees: number;
  readonly rewards: number;
  readonly active: number;
  readonly upper: number;
  readonly paper: boolean;
  readonly neverRange: boolean;
  readonly liveX?: bigint | null | undefined;
  readonly liveY?: bigint | null | undefined;
}

function factsFrom(p: FillParams): UnfilledSingleSidedFacts {
  return {
    entryAmountXUsd: p.entryX,
    entryAmountYUsd: p.entryY,
    cumulativeFeesClaimedUsd: p.fees,
    cumulativeRewardsClaimedUsd: p.rewards,
    activeBinId: p.active,
    upperBinId: p.upper,
    paperTrading: p.paper,
    paperNeverInRange: p.neverRange,
    liveAmountXAtomic: p.liveX,
    liveAmountYAtomic: p.liveY,
  };
}

function entryQuoteOnly(p: FillParams): boolean {
  if (p.entryX !== 0) return false;
  if (p.entryY === null) return false;
  if (!Number.isFinite(p.entryY)) return false;
  return p.entryY > 0;
}

function liveHoldingsQuoteOnly(p: FillParams): boolean {
  const x = p.liveX;
  const y = p.liveY;
  if (x === null || x === undefined) return false;
  if (y === null || y === undefined) return false;
  if (x !== 0n) return false;
  return y > 0n;
}

function fillProofOk(p: FillParams): boolean {
  if (p.paper) return p.neverRange;
  return liveHoldingsQuoteOnly(p);
}

/** Independent reference mirror of `isProvablyUnfilledSingleSidedY`. */
function referenceProvablyUnfilled(p: FillParams): boolean {
  if (!Number.isFinite(p.active) || !Number.isFinite(p.upper)) return false;
  if (p.active <= p.upper) return false;
  if (!entryQuoteOnly(p)) return false;
  if (p.fees !== 0 || p.rewards !== 0) return false;
  return fillProofOk(p);
}

describe("property: isProvablyUnfilledSingleSidedY fill-evidence invariants", () => {
  it("never proves unfilled when any contradicting fill evidence is present, and matches the exact condition", async () => {
    await fc.assert(
      fc.property(fillFactsArb, (p) => {
        const result = isProvablyUnfilledSingleSidedY(factsFrom(p));
        const aboveRange = p.active > p.upper;
        expect(result).toBe(
          aboveRange && entryQuoteOnly(p) && p.fees === 0 && p.rewards === 0 && fillProofOk(p),
        );
        expect(result).toBe(referenceProvablyUnfilled(p));
      }),
      { numRuns: NUM_RUNS, seed: SEED },
    );
  });

  it("fails closed live when holdings are unknown (null/undefined) while accepting Y-only holdings", () => {
    const baseFacts = {
      entryAmountXUsd: 0,
      entryAmountYUsd: 48.3,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      activeBinId: -198,
      upperBinId: -206,
      paperTrading: false,
      paperNeverInRange: false,
    } satisfies UnfilledSingleSidedFacts;
    expect(isProvablyUnfilledSingleSidedY(baseFacts)).toBe(false); // holdings absent
    expect(
      isProvablyUnfilledSingleSidedY({
        ...baseFacts,
        liveAmountXAtomic: null,
        liveAmountYAtomic: 100n,
      }),
    ).toBe(false);
    expect(
      isProvablyUnfilledSingleSidedY({
        ...baseFacts,
        liveAmountXAtomic: 0n,
        liveAmountYAtomic: undefined,
      }),
    ).toBe(false);
    expect(
      isProvablyUnfilledSingleSidedY({
        ...baseFacts,
        liveAmountXAtomic: 0n,
        liveAmountYAtomic: 100n,
      }),
    ).toBe(true);
  });
});

describe("property: planChaseUpRange below-market geometry", () => {
  it("plans only a strictly below-active symmetric band and rejects non-below-market inputs", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -5000, max: 5000 }),
        fc.integer({ min: -100, max: 20 }),
        fc.integer({ min: 1, max: 100 }),
        (activeBinId, dipOffsetBins, halfWidthBins) => {
          const range = planChaseUpRange({ activeBinId, dipOffsetBins, halfWidthBins });
          const shouldPlan = dipOffsetBins < 0 && dipOffsetBins + halfWidthBins < 0;
          if (range === null) {
            expect(shouldPlan).toBe(false);
            return;
          }
          expect(shouldPlan).toBe(true);
          expect(range.newUpperBinId).toBeLessThan(activeBinId);
          expect(range.newLowerBinId).toBeLessThanOrEqual(range.newUpperBinId);
          expect(range.newUpperBinId - range.newLowerBinId).toBe(2 * halfWidthBins);
          expect(range.newLowerBinId).toBe(activeBinId + dipOffsetBins - halfWidthBins);
          expect(range.newUpperBinId).toBe(activeBinId + dipOffsetBins + halfWidthBins);
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 1 },
    );
  });
});

describe("property: evaluateRunnerRelist truth-table invariants", () => {
  const relistArb = fc.record({
    filled: fc.boolean(),
    active: fc.integer({ min: -5000, max: 5000 }),
    lower: fc.integer({ min: -5000, max: 5000 }),
    upper: fc.integer({ min: -5000, max: 5000 }),
    paper: fc.boolean(),
    forceable: fc.boolean(),
  });

  it("unfilled never relists, below-range never relists, in-range always holds, above-range actionable relists", async () => {
    await fc.assert(
      fc.property(relistArb, (v) => {
        const action: RunnerRelistAction = evaluateRunnerRelist({
          filled: v.filled,
          activeBinId: v.active,
          lowerBinId: v.lower,
          upperBinId: v.upper,
          paperTrading: v.paper,
          legForceableLive: v.forceable,
        }).action;
        const actionable = v.paper || v.forceable;
        const validActions: ReadonlyArray<RunnerRelistAction> = [
          "relist",
          "dump",
          "hold",
          "blocked-live",
        ];
        expect(validActions).toContain(action);

        if (!v.filled) {
          expect(action).toBe("hold");
          expect(action).not.toBe("relist");
        }
        if (v.active < v.lower) expect(action).not.toBe("relist");
        if (v.lower <= v.active && v.active <= v.upper) {
          expect(action).toBe("hold");
        }

        if (!v.filled) return;
        if (v.active < v.lower) {
          expect(action).toBe("dump");
        } else if (v.active > v.upper) {
          expect(action).toBe(actionable ? "relist" : "blocked-live");
        } else {
          expect(action).toBe("hold");
        }
      }),
      { numRuns: NUM_RUNS, seed: SEED + 2 },
    );
  });
});

describe("property: differential fuzz against independent references", () => {
  it("planRelistRange and planRunnerChaseUp agree with reference geometry", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -5000, max: 5000 }),
        fc.integer({ min: -10, max: 100 }),
        (activeBinId, widthInput) => {
          const range = planRelistRange({ activeBinId, halfWidthBins: widthInput });
          if (widthInput < 1) {
            expect(range).toBeNull();
            return;
          }
          const halfWidth = Math.floor(widthInput);
          expect(range).toEqual({
            newLowerBinId: activeBinId + halfWidth + 1,
            newUpperBinId: activeBinId + halfWidth + 1 + 2 * halfWidth,
          });
          expect(range!.newLowerBinId).toBeGreaterThan(activeBinId);
          expect(range!.newUpperBinId - range!.newLowerBinId).toBe(2 * halfWidth);
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 3 },
    );

    await fc.assert(
      fc.property(
        fc.integer({ min: -5000, max: 5000 }),
        fc.integer({ min: -5000, max: 5000 }),
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: -100, max: 0 }),
        fc.integer({ min: 1, max: 100 }),
        (anchorBinId, activeBinId, everyBins, dipOffsetBins, halfWidthBins) => {
          const plan = planRunnerChaseUp({
            anchorBinId,
            activeBinId,
            everyBins,
            dipOffsetBins,
            halfWidthBins,
          });
          const driftBins = activeBinId - anchorBinId;
          const range = planChaseUpRange({ activeBinId, dipOffsetBins, halfWidthBins });
          if (driftBins < everyBins || range === null) {
            expect(plan).toBeNull();
            return;
          }
          expect(plan).toEqual({
            ...range,
            driftBins,
          });
          expect(plan!.newUpperBinId).toBeLessThan(activeBinId);
          expect(plan!.driftBins).toBeGreaterThanOrEqual(everyBins);
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 4 },
    );
  });

  it("paperFillProvenByFees agrees with its fill-proof reference on arbitrary inputs", async () => {
    await fc.assert(
      fc.property(
        nullableNonNegativeAmountArb,
        nullableNonNegativeAmountArb,
        fc.double({ min: 0, max: 1_000_000, noNaN: true, noDefaultInfinity: true }),
        fc.boolean(),
        (entryAmountXUsd, entryAmountYUsd, cumulativeFeesClaimedUsd, inRangeObserved) => {
          const ts = paperFillProvenByFees({
            entryAmountXUsd,
            entryAmountYUsd,
            cumulativeFeesClaimedUsd,
            inRangeObserved,
          });
          const quoteOnly =
            entryAmountXUsd === 0 &&
            entryAmountYUsd !== null &&
            Number.isFinite(entryAmountYUsd) &&
            entryAmountYUsd > 0;
          const expected =
            quoteOnly &&
            ((Number.isFinite(cumulativeFeesClaimedUsd) && cumulativeFeesClaimedUsd > 0) ||
              inRangeObserved);
          expect(ts).toBe(expected);
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 5 },
    );
  });

  it("realized time-in-range + net-bleed age floors clamp down only and never inflate", async () => {
    const floorArb = fc.record({
      scan: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: undefined }),
      defaultFloor: fc.option(fc.integer({ min: 0, max: 2_000_000 }), { nil: undefined }),
      override: fc.option(fc.integer({ min: 0, max: 200_000_000 }), { nil: undefined }),
    });

    await fc.assert(
      fc.property(floorArb, (v) => {
        const base = Math.max(
          5 * (v.scan ?? 60_000),
          v.defaultFloor ?? DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS,
        );
        const expected = v.override === undefined ? base : Math.min(v.override, base);
        const actual = resolveRealizedTimeInRangeMinTrackedMs({
          scanIntervalMs: v.scan,
          defaultFloorMs: v.defaultFloor,
          overrideMs: v.override,
        });
        expect(actual).toBe(expected);
        expect(actual).toBeLessThanOrEqual(base);
        if (v.override === undefined) expect(actual).toBe(base);
        if (v.override !== undefined && v.override > base) expect(actual).toBe(base);
        if (v.override === 0) expect(actual).toBe(0);

        // The floor is the trust boundary for realized time-in-range: a
        // shorter window is unknown (null), a mature one is in [0,1].
        if (actual > 0) {
          expect(
            timeInRangeFractionFromStats(
              { inRangeMs: 0, trackedRangeMs: actual - 1, lastObservedAtMs: 1 },
              actual,
            ),
          ).toBeNull();
          const fraction = timeInRangeFractionFromStats(
            { inRangeMs: actual, trackedRangeMs: actual, lastObservedAtMs: 1 },
            actual,
          );
          expect(fraction).toBe(1);
        }
      }),
      { numRuns: NUM_RUNS, seed: SEED + 6 },
    );

    await fc.assert(
      fc.property(
        fc.option(fc.integer({ min: 0, max: 2_000_000 }), { nil: undefined }),
        fc.option(fc.integer({ min: 0, max: 200_000_000 }), { nil: undefined }),
        (defaultFloor, override) => {
          const floor = defaultFloor ?? DEFAULT_NET_BLEED_MIN_AGE_MS;
          const expected = override === undefined ? floor : Math.min(override, floor);
          const actual = resolveNetBleedMinAgeMs(override, defaultFloor);
          expect(actual).toBe(expected);
          expect(actual).toBeLessThanOrEqual(floor);
          if (override === 0) expect(actual).toBe(0);
          if (override !== undefined && override > floor) expect(actual).toBe(floor);
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 7 },
    );
  });
});

describe("property: numeric edge inputs never crash, emit NaN, or overflow", () => {
  const edgeNumbers = [
    Number.NEGATIVE_INFINITY,
    -Number.MAX_SAFE_INTEGER,
    -5000,
    -13.5,
    -0,
    0,
    0.5,
    1,
    100,
    5000,
    Number.MAX_SAFE_INTEGER,
    Number.POSITIVE_INFINITY,
    Number.NaN,
  ] as const;
  const edgeArb = fc.constantFrom(...edgeNumbers);

  it("planChaseUpRange returns null or a finite, valid below-active band for every edge value", async () => {
    await fc.assert(
      fc.property(edgeArb, edgeArb, edgeArb, (activeBinId, dipOffsetBins, halfWidthBins) => {
        const range = planChaseUpRange({ activeBinId, dipOffsetBins, halfWidthBins });
        if (range === null) return;
        expect(Number.isNaN(range.newLowerBinId)).toBe(false);
        expect(Number.isNaN(range.newUpperBinId)).toBe(false);
        expect(Number.isFinite(range.newLowerBinId)).toBe(true);
        expect(Number.isFinite(range.newUpperBinId)).toBe(true);
        expect(range.newUpperBinId).toBeLessThan(activeBinId);
        expect(range.newLowerBinId).toBeLessThanOrEqual(range.newUpperBinId);
      }),
      { numRuns: 600, seed: SEED + 8 },
    );
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(
        planChaseUpRange({ activeBinId: bad, dipOffsetBins: -13, halfWidthBins: 5 }),
      ).toBeNull();
      expect(
        planChaseUpRange({ activeBinId: 5000, dipOffsetBins: bad, halfWidthBins: 5 }),
      ).toBeNull();
      expect(
        planChaseUpRange({ activeBinId: 5000, dipOffsetBins: -13, halfWidthBins: bad }),
      ).toBeNull();
    }
    expect(
      planChaseUpRange({ activeBinId: 5000.5, dipOffsetBins: -13, halfWidthBins: 5 }),
    ).toBeNull();
    // Fractional half-width floors exactly like the live geometry helper.
    const fractional = planChaseUpRange({
      activeBinId: 5000,
      dipOffsetBins: -13,
      halfWidthBins: 5.9,
    });
    expect(fractional).toEqual({ newLowerBinId: 4982, newUpperBinId: 4992 });
  });

  it("evaluateRunnerRelist remains total on edge bins (non-finite active holds)", async () => {
    await fc.assert(
      fc.property(
        edgeArb,
        edgeArb,
        edgeArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (activeBinId, lowerBinId, upperBinId, filled, paperTrading, legForceableLive) => {
          const verdict = evaluateRunnerRelist({
            filled,
            activeBinId,
            lowerBinId,
            upperBinId,
            paperTrading,
            legForceableLive,
          });
          expect(["relist", "dump", "hold", "blocked-live"]).toContain(verdict.action);
          if (!Number.isFinite(activeBinId)) expect(verdict.action).toBe("hold");
          if (!filled) expect(verdict.action).toBe("hold");
        },
      ),
      { numRuns: 600, seed: SEED + 9 },
    );
    expect(
      evaluateRunnerRelist({
        filled: true,
        activeBinId: Number.NaN,
        lowerBinId: 4980,
        upperBinId: 5000,
        paperTrading: true,
        legForceableLive: true,
      }).action,
    ).toBe("hold");
  });

  it("isProvablyUnfilledSingleSidedY never proves unfilled on NaN/Infinity/negative inputs", async () => {
    const weirdNumberArb = fc.constantFrom(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      -0,
      0,
      0.001,
      1000,
    );
    const weirdAmountArb = fc.oneof(fc.constant(null), weirdNumberArb);
    const weirdBinArb = fc.constantFrom(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -5000,
      0,
      5000,
    );
    const weirdHoldingArb = fc.constantFrom<bigint | null | undefined>(null, undefined, 0n, 1n);
    await fc.assert(
      fc.property(
        weirdAmountArb,
        weirdAmountArb,
        weirdNumberArb,
        weirdNumberArb,
        weirdBinArb,
        weirdBinArb,
        fc.boolean(),
        fc.boolean(),
        weirdHoldingArb,
        weirdHoldingArb,
        (entryX, entryY, fees, rewards, active, upper, paper, neverRange, liveX, liveY) => {
          const params: FillParams = {
            entryX,
            entryY,
            fees,
            rewards,
            active,
            upper,
            paper,
            neverRange,
            liveX,
            liveY,
          };
          const result = isProvablyUnfilledSingleSidedY(factsFrom(params));
          expect(result).toBe(referenceProvablyUnfilled(params));
        },
      ),
      { numRuns: 600, seed: SEED + 10 },
    );
  });

  it("observation-window floor helpers stay finite on NaN/Infinity/negative edge inputs", () => {
    const badNumbers = [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      -0,
      0,
      60_000,
      Number.MAX_SAFE_INTEGER,
    ] as const;
    for (const scan of badNumbers) {
      for (const floor of badNumbers) {
        for (const override of badNumbers) {
          const tir = resolveRealizedTimeInRangeMinTrackedMs({
            scanIntervalMs: scan,
            defaultFloorMs: floor,
            overrideMs: override,
          });
          expect(Number.isNaN(tir)).toBe(false);
          expect(Number.isFinite(tir)).toBe(true);
          expect(tir).toBeGreaterThanOrEqual(0);

          const netAge = resolveNetBleedMinAgeMs(override, floor);
          const netFloor =
            floor !== undefined && Number.isFinite(floor) && floor >= 0
              ? floor
              : DEFAULT_NET_BLEED_MIN_AGE_MS;
          expect(Number.isNaN(netAge)).toBe(false);
          expect(Number.isFinite(netAge)).toBe(true);
          expect(netAge).toBeGreaterThanOrEqual(0);
          expect(netAge).toBeLessThanOrEqual(netFloor);
        }
      }
    }
    // Explicit edge semantics preserved: 0 disables; 12h cannot inflate above base.
    expect(
      resolveRealizedTimeInRangeMinTrackedMs({
        scanIntervalMs: 60_000,
        defaultFloorMs: 900_000,
        overrideMs: 0,
      }),
    ).toBe(0);
    expect(
      resolveRealizedTimeInRangeMinTrackedMs({
        scanIntervalMs: 60_000,
        defaultFloorMs: 900_000,
        overrideMs: 43_200_000,
      }),
    ).toBe(900_000);
    expect(resolveNetBleedMinAgeMs(43_200_000, 900_000)).toBe(900_000);
    expect(resolveNetBleedMinAgeMs(0, 900_000)).toBe(0);
  });
});
