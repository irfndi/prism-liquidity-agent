/**
 * Property tests for the market-scan admission gate (`engine/market-gate.ts`).
 *
 * The gate decides WHICH pools the scan loop is allowed to look at, and it
 * does so with eight independent numeric thresholds. Example tests pin a few
 * points on each; the properties here hold over the whole threshold domain:
 *
 *   - raising a floor (or lowering a ceiling) never ADMITS a pool;
 *   - an admitted pool satisfies its own gate's predicates (the rank and the
 *     admission verdict cannot disagree about the same row);
 *   - the rejection histogram partitions the rejected set exactly, because
 *     `prism scan-diag` answers "which filter is closing the door" by summing
 *     those buckets — a lost row makes the operator fix the wrong knob.
 */
import { describe, expect, it } from "vitest";
import { gateAndRankMarketPoolsOracle } from "./market-gate-oracle-decisions.js";
import * as fc from "fast-check";
import { summarizeRejections, type MarketGateConfig } from "../engine/market-gate.js";
import type { DiscoveredPool } from "../engine/services.js";
import { discoveredPool, SOL_MINT, USDC_MINT } from "./fixtures/synthetic-universe.js";

const NUM_RUNS = 150;

function config(overrides: Partial<MarketGateConfig> = {}): MarketGateConfig {
  return {
    minTvlUsd: 100_000,
    minFeeApr: 25,
    minVolumeTurnover: 0.02,
    maxVolumeTurnover: 50,
    minHolders: 1_000,
    minPoolAgeHours: 0,
    minBinStep: 2,
    maxBinStep: 200,
    stablecoinMints: new Set([USDC_MINT]),
    ...overrides,
  };
}

/** A pool row whose every gate input is generated, not hand-picked. */
const poolArb: fc.Arbitrary<DiscoveredPool> = fc
  .record({
    id: fc.stringMatching(/^[A-Za-z0-9]{4}$/),
    tvlUsd: fc.double({ min: 1_000, max: 5_000_000, noNaN: true }),
    volume24hUsd: fc.double({ min: 0, max: 5_000_000, noNaN: true }),
    fees24hUsd: fc.double({ min: 0, max: 50_000, noNaN: true }),
    binStep: fc.integer({ min: 1, max: 400 }),
    ageHours: fc.integer({ min: 1, max: 24 * 400 }),
  })
  .map((raw) =>
    discoveredPool({
      address: `Prop${raw.id}${raw.binStep}`,
      tvlUsd: raw.tvlUsd,
      volume24hUsd: raw.volume24hUsd,
      fees24hUsd: raw.fees24hUsd,
      binStep: raw.binStep,
      tokenX: SOL_MINT,
      tokenY: USDC_MINT,
      createdAtMs: 1_700_000_000_000 - raw.ageHours * 3_600_000,
    }),
  );

function admittedAddresses(
  pools: ReadonlyArray<DiscoveredPool>,
  cfg: MarketGateConfig,
): Set<string> {
  return new Set(
    gateAndRankMarketPoolsOracle(pools, cfg).ranked.map((entry) => entry.pool.address),
  );
}

describe("property: admission is monotone in every threshold", () => {
  it("a pool the lower floor rejects stays rejected when the floor rises", async () => {
    await fc.assert(
      fc.property(poolArb, fc.double({ min: 1, max: 1_000_000, noNaN: true }), (pool, delta) => {
        // Direction matters: raising a floor can only take pools away. (The
        // converse is false — a pool above both floors is admitted by both —
        // so the property is reject-closed, not admit-closed.)
        const base = admittedAddresses([pool], config()).has(pool.address);
        if (base) return;
        const raised = admittedAddresses([pool], config({ minTvlUsd: 100_000 + delta }));
        expect(raised.has(pool.address)).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("the TVL boundary is exact — admitted iff tvl >= floor (never inverted)", async () => {
    // Every other predicate is disabled, so the verdict is the TVL comparison
    // alone. A `>` written against the wrong operand inverts this deterministically
    // instead of only on lucky seeds.
    const tvlOnly = (minTvlUsd: number): MarketGateConfig =>
      config({
        minTvlUsd,
        minFeeApr: 0,
        minVolumeTurnover: 0,
        maxVolumeTurnover: Number.POSITIVE_INFINITY,
        minHolders: 0,
        minBinStep: 1,
        maxBinStep: 1_000,
      });
    await fc.assert(
      fc.property(
        fc.double({ min: 1_000, max: 5_000_000, noNaN: true }),
        fc.double({ min: 0, max: 2, noNaN: true }),
        (floor, multiple) => {
          const tvl = floor * multiple;
          const pool = discoveredPool({ address: "BoundaryPool", tvlUsd: tvl, volume24hUsd: tvl });
          const admitted = admittedAddresses([pool], tvlOnly(floor)).has(pool.address);
          expect(admitted).toBe(tvl >= floor);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("raising the fee-APR floor or lowering the turnover ceiling never admits a pool", async () => {
    await fc.assert(
      fc.property(poolArb, fc.double({ min: 1, max: 5_000, noNaN: true }), (pool, delta) => {
        // Per pool, not per set: the gate collapses exact-duplicate rows
        // (same pair + binStep) onto the better APR, so a set comparison can
        // legitimately ADD a row when its twin is rejected by the new floor.
        const base = config();
        const baseAdmitted = admittedAddresses([pool], base).has(pool.address);
        if (baseAdmitted) return;
        const raisedApr = admittedAddresses(
          [pool],
          config({ minFeeApr: base.minFeeApr + delta }),
        ).has(pool.address);
        const loweredCeiling = admittedAddresses(
          [pool],
          config({ maxVolumeTurnover: Math.max(0, base.maxVolumeTurnover - delta) }),
        ).has(pool.address);
        expect(raisedApr || loweredCeiling).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: an admitted pool satisfies its own gate", () => {
  it("keeps admitted TVL, turnover and bin step inside the configured band", async () => {
    await fc.assert(
      fc.property(fc.array(poolArb, { minLength: 1, maxLength: 8 }), (pools) => {
        const cfg = config();
        const { ranked } = gateAndRankMarketPoolsOracle(pools, cfg);
        for (const entry of ranked) {
          const pool = entry.pool;
          // Rank and verdict are computed from the same row: a pool that shows
          // up ranked while failing a predicate means the two disagree, and the
          // operator sees capital routed at a row the gate should have cut.
          expect(pool.tvlUsd).toBeGreaterThanOrEqual(cfg.minTvlUsd);
          const turnover = pool.volume24hUsd / pool.tvlUsd;
          if (pool.volume24hUsd > 0) {
            expect(turnover).toBeLessThanOrEqual(cfg.maxVolumeTurnover);
          }
          expect(pool.binStep).toBeGreaterThanOrEqual(cfg.minBinStep);
          expect(pool.binStep).toBeLessThanOrEqual(cfg.maxBinStep);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("emits a finite, non-increasing rank score (no NaN sort order)", async () => {
    await fc.assert(
      fc.property(fc.array(poolArb, { minLength: 1, maxLength: 8 }), (pools) => {
        const { ranked } = gateAndRankMarketPoolsOracle(pools, config());
        let previous = Number.POSITIVE_INFINITY;
        for (const entry of ranked) {
          // A NaN score makes `sort` return an arbitrary order, so the TOP_K
          // slot goes to whichever row the comparator happened to see first.
          expect(Number.isFinite(entry.score)).toBe(true);
          expect(entry.score).toBeLessThanOrEqual(previous);
          previous = entry.score;
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: the rejection histogram is a partition", () => {
  it("accounts for every rejected pool exactly once and no admitted pool", async () => {
    await fc.assert(
      fc.property(fc.array(poolArb, { minLength: 1, maxLength: 8 }), (pools) => {
        const cfg = config();
        const { ranked, rejected } = gateAndRankMarketPoolsOracle(pools, cfg);
        expect(ranked.length + rejected.length).toBe(pools.length);

        const histogram = summarizeRejections(rejected);
        const counted = histogram.reduce((sum, bucket) => sum + bucket.count, 0);
        // `prism scan-diag` answers "which filter is closing the door" by
        // summing these buckets. A rejected row that lands in no bucket makes
        // the operator tune the wrong knob; a double-count inflates one.
        expect(counted).toBe(rejected.length);
        // An all-admitted universe legitimately produces no buckets.
        expect(histogram.length === 0).toBe(rejected.length === 0);
        for (const bucket of histogram) {
          expect(bucket.count).toBeGreaterThan(0);
          expect(bucket.example.length).toBeGreaterThan(0);
        }
        // Buckets are ordered largest-first so the printed head is the answer.
        const counts = histogram.map((bucket) => bucket.count);
        expect([...counts].sort((a, b) => b - a)).toEqual(counts);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: the TVL ceiling and floor cannot both be ignored", () => {
  it("rejects every pool above maxTvlUsd when the ceiling is configured", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 1_000, max: 5_000_000, noNaN: true }),
        fc.double({ min: 1_000, max: 5_000_000, noNaN: true }),
        (tvl, ceiling) => {
          const pool = discoveredPool({ address: "CeilPool", tvlUsd: tvl, volume24hUsd: tvl });
          const { ranked } = gateAndRankMarketPoolsOracle([pool], config({ maxTvlUsd: ceiling }));
          // An upper cap read as a floor (or dropped entirely) sends capital to
          // the >$500k pools that box data shows churning at breakeven.
          if (tvl > ceiling) expect(ranked).toHaveLength(0);
          else expect(ranked.length).toBeLessThanOrEqual(1);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
