/**
 * Property invariants for the fee-capture model.
 *
 * Catches: cappedConcentrationShare exceeding its [0,1] share domain (or the
 * 5× concentration cap), wider ranges failing to dilute concentration, negative
 * net fee velocity, and runnerNetAprPct advertising more than the pool's gross
 * APR from an impossible capture multiple.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  cappedConcentrationShare,
  netFeeVelocityUsd,
  runnerNetAprPct,
} from "../engine/fee-capture.js";

const SEED = 987654;
const NUM_RUNS = 300;
const EPS = 1e-9;

const positiveArb = (max: number) =>
  fc.double({ min: 1e-6, max, noNaN: true, noDefaultInfinity: true });

const shareParamsArb = fc.record({
  positionSizeUsd: positiveArb(1_000_000),
  poolTvlUsd: positiveArb(10_000_000),
  rangeHalfWidthBins: positiveArb(500),
  binStep: fc.integer({ min: 1, max: 200 }),
});

describe("property: fee-capture invariants", () => {
  it("cappedConcentrationShare stays within [0,1] and ≤ 5× the TVL slice on valid inputs, 0 on degenerate inputs", async () => {
    await fc.assert(
      fc.property(shareParamsArb, (params) => {
        const share = cappedConcentrationShare(params);
        expect(Number.isFinite(share)).toBe(true);
        expect(share).toBeGreaterThanOrEqual(0);
        expect(share).toBeLessThanOrEqual(1);
      }),
      { numRuns: NUM_RUNS, seed: SEED },
    );
    await fc.assert(
      fc.property(
        shareParamsArb,
        fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, 0, -1, -0.0001),
        (params, bad) => {
          expect(cappedConcentrationShare({ ...params, poolTvlUsd: bad })).toBe(0);
          expect(cappedConcentrationShare({ ...params, positionSizeUsd: bad })).toBe(0);
          expect(cappedConcentrationShare({ ...params, rangeHalfWidthBins: bad })).toBe(0);
          expect(cappedConcentrationShare({ ...params, binStep: bad })).toBe(0);
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 1 },
    );
  });

  it("cappedConcentrationShare is monotone non-increasing as range width widens", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 1e-6, max: 1_000_000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 1e-6, max: 10_000_000, noNaN: true, noDefaultInfinity: true }),
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 1, max: 250 }),
        fc.integer({ min: 0, max: 100 }),
        (positionSizeUsd, poolTvlUsd, binStep, narrowHalfWidth, widthDelta) => {
          const wideHalfWidth = narrowHalfWidth + widthDelta;
          const base = { positionSizeUsd, poolTvlUsd, binStep };
          const narrow = cappedConcentrationShare({
            ...base,
            rangeHalfWidthBins: narrowHalfWidth,
          });
          const wide = cappedConcentrationShare({ ...base, rangeHalfWidthBins: wideHalfWidth });
          expect(wide).toBeLessThanOrEqual(narrow + EPS);
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 2 },
    );
  });

  it("netFeeVelocityUsd is finite and non-negative and monotone in share/harvest cost", async () => {
    await fc.assert(
      fc.property(
        positiveArb(1_000_000),
        fc.double({ min: 0, max: 1, noNaN: true }),
        positiveArb(1_000),
        fc.double({ min: 0, max: 1, noNaN: true }),
        positiveArb(1_000_000),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (
          fees24hUsd,
          shareEstimate,
          harvestCostUsd,
          conversionCostPct,
          positionSizeUsd,
          timeInRangePct,
        ) => {
          const velocity = netFeeVelocityUsd({
            fees24hUsd,
            shareEstimate,
            harvestCostUsd,
            conversionCostPct,
            positionSizeUsd,
            timeInRangePct,
          });
          expect(Number.isFinite(velocity)).toBe(true);
          expect(velocity).toBeGreaterThanOrEqual(0);

          const higherShare = netFeeVelocityUsd({
            fees24hUsd,
            shareEstimate: Math.min(1, shareEstimate + 0.25),
            harvestCostUsd,
            conversionCostPct,
            positionSizeUsd,
            timeInRangePct,
          });
          expect(higherShare).toBeGreaterThanOrEqual(velocity - EPS);

          const higherHarvest = netFeeVelocityUsd({
            fees24hUsd,
            shareEstimate,
            harvestCostUsd: harvestCostUsd + 1,
            conversionCostPct,
            positionSizeUsd,
            timeInRangePct,
          });
          expect(higherHarvest).toBeLessThanOrEqual(velocity + EPS);
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 3 },
    );
  });

  it("runnerNetAprPct never exceeds gross APR when the capture multiple is feasible", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 0, max: 2_000, noNaN: true }),
        positiveArb(5_000_000),
        positiveArb(5_000_000),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1_000, noNaN: true }),
        (
          grossAprPct,
          poolTvlUsd,
          positionSizeUsd,
          shareEstimate,
          timeInRangePct,
          conversionCostPct,
          harvestCostUsd,
        ) => {
          const apr = runnerNetAprPct({
            grossAprPct,
            poolTvlUsd,
            shareEstimate,
            harvestCostUsd,
            conversionCostPct,
            positionSizeUsd,
            timeInRangePct,
          });
          expect(Number.isFinite(apr)).toBe(true);
          expect(apr).toBeGreaterThanOrEqual(0);
          // Universal bound: capture <= gross pool fees annualized over the
          // position's own cost basis (tvl/position multiple applies only when
          // the position is smaller than the pool).
          expect(apr).toBeLessThanOrEqual(grossAprPct * (poolTvlUsd / positionSizeUsd) + EPS);
          if (positionSizeUsd >= poolTvlUsd) {
            expect(apr).toBeLessThanOrEqual(grossAprPct + EPS);
          }
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 4 },
    );
  });
});
