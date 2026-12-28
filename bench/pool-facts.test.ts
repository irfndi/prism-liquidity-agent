import { describe, expect, it } from "vitest";
import { VENUE_CAPABILITIES, venueById, type VenueId } from "../engine/venue.js";
import { driftGateRejectedFromFacts, projectPoolFacts } from "../engine/pool-facts.js";
import {
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
} from "../engine/cycle/quantized-pool-context.js";
import { driftEnterGateRejected } from "../engine/cycle/decide-pool.js";
import { makeBinArray, makePool } from "./helpers.js";
import type { PoolMetrics } from "../engine/types.js";

function metricsFor(pool: ReturnType<typeof makePool>): PoolMetrics {
  return {
    pool,
    binArray: makeBinArray(pool.activeBinId),
    tvlVelocity: 0,
    feeIlRatio: 3,
    volumeAuthenticity: 0.9,
    volumeAuthenticityMilli: 900,
    binUtilization: 0.8,
    binUtilizationActive: 32,
    binUtilizationTotal: 40,
    provenance: "datapi",
    binUtilizationKnown: true,
    netDriftBins: 0,
    farmAprPct: 0,
  };
}

describe("PoolFacts capability projection per venue", () => {
  for (const venue of VENUE_CAPABILITIES) {
    // oxlint-disable-next-line complexity -- one fixture asserting every capability-gated field per venue.
    it(`${venue.id}: exposes bin geometry only on bin venues and tick geometry only on tick venues`, () => {
      const facts = projectPoolFacts({
        venue: venue.id,
        activeBinId: 101,
        lowerBinId: 95,
        upperBinId: 110,
        binStep: 100,
        currentTick: 1000,
        lowerTick: 900,
        upperTick: 1200,
        tickSpacing: 60,
        netDriftBins: -3,
        binUtilizationPpm: 800_000,
      });
      const isBins = venue.pricingModel === "bins";
      const isTicks = venue.pricingModel === "concentrated-ticks";
      expect(facts.chainId).toBe(venueById(venue.id).chainId);
      expect(facts.ranged).toBe(venue.ranged);
      expect(facts.spacingBps).toBe(isBins ? 100 : isTicks ? 60 : null);
      expect(facts.activeBinId).toBe(isBins ? 101 : null);
      expect(facts.lowerBinId).toBe(isBins ? 95 : null);
      expect(facts.upperBinId).toBe(isBins ? 110 : null);
      expect(facts.netDriftBins).toBe(isBins ? -3 : null);
      expect(facts.netDriftBps).toBe(isBins ? -300 : null);
      expect(facts.currentTick).toBe(isTicks ? 1000 : null);
      expect(facts.lowerTick).toBe(isTicks ? 900 : null);
      expect(facts.upperTick).toBe(isTicks ? 1200 : null);
      expect(facts.binUtilizationPpm).toBe(venue.hasBinUtilization ? 800_000 : null);
    });
  }
});

describe("PoolFacts bps range / OOR / drift", () => {
  it("computes signed edge distances and range width in bps for bin ranges", () => {
    const inside = projectPoolFacts({
      venue: "meteora-dlmm",
      activeBinId: 100,
      lowerBinId: 90,
      upperBinId: 110,
      binStep: 100,
    });
    expect(inside.inRange).toBe(true);
    expect(inside.oorSide).toBeNull();
    expect(inside.lowerEdgeDistanceBps).toBe(1_000);
    expect(inside.upperEdgeDistanceBps).toBe(1_000);
    expect(inside.rangeWidthBps).toBe(2_000);

    const above = projectPoolFacts({
      venue: "meteora-dlmm",
      activeBinId: 115,
      lowerBinId: 90,
      upperBinId: 110,
      binStep: 100,
    });
    expect(above.inRange).toBe(false);
    expect(above.oorSide).toBe("above");
    expect(above.upperEdgeDistanceBps).toBe(-500);

    const below = projectPoolFacts({
      venue: "meteora-dlmm",
      activeBinId: 85,
      lowerBinId: 90,
      upperBinId: 110,
      binStep: 100,
    });
    expect(below.inRange).toBe(false);
    expect(below.oorSide).toBe("below");
  });

  it("uses tick-price ratios for tick venues and price ratios when prices are given", () => {
    const ticks = projectPoolFacts({
      venue: "orca-whirlpool",
      currentTick: 1_008,
      lowerTick: 900,
      upperTick: 1_000,
      tickSpacing: 8,
    });
    expect(ticks.inRange).toBe(false);
    expect(ticks.oorSide).toBe("above");
    expect(ticks.lowerEdgeDistanceBps).toBe(109);
    expect(ticks.upperEdgeDistanceBps).toBe(-8);

    const atUpper = projectPoolFacts({
      venue: "orca-whirlpool",
      currentTick: 1_000,
      lowerTick: 900,
      upperTick: 1_000,
      tickSpacing: 8,
    });
    expect(atUpper.inRange).toBe(false);
    expect(atUpper.oorSide).toBe("above");

    const symmetric = projectPoolFacts({
      venue: "robinhood-evm",
      currentTick: 0,
      lowerTick: -60,
      upperTick: 60,
      tickSpacing: 60,
    });
    expect(symmetric.inRange).toBe(true);
    expect(symmetric.lowerEdgeDistanceBps).toBe(60);
    expect(symmetric.upperEdgeDistanceBps).toBe(60);
    expect(symmetric.rangeWidthBps).toBe(121);

    const price = projectPoolFacts({
      venue: "meteora-dlmm-pro",
      currentPrice: 2,
      lowerPrice: 1.9,
      upperPrice: 2.1,
    });
    expect(price.inRange).toBe(true);
    expect(price.lowerEdgeDistanceBps).toBe(526);
    expect(price.upperEdgeDistanceBps).toBe(476);
  });

  it("never fabricates a range for constant-product venues", () => {
    const facts = projectPoolFacts({
      venue: "raydium-cpmm",
      currentPrice: 2,
      lowerPrice: 1,
      upperPrice: 3,
      activeBinId: 1,
      lowerBinId: 0,
      upperBinId: 2,
    });
    expect(facts.inRange).toBeNull();
    expect(facts.oorSide).toBeNull();
    expect(facts.lowerEdgeDistanceBps).toBeNull();
    expect(facts.netDriftBps).toBeNull();
  });
});

describe("drift gate parity over PoolFacts", () => {
  it("matches the legacy integer-bin comparison across a seeded grid (DLMM)", () => {
    const binSteps = [1, 10, 20, 25, 80, 100, 200, 400];
    const floors = [-30, -20, -10, -5, -1, 0, 5];
    for (const binStep of binSteps) {
      for (const floor of floors) {
        for (let drift = -40; drift <= 40; drift += 1) {
          const facts = projectPoolFacts({
            venue: "meteora-dlmm",
            binStep,
            netDriftBins: drift,
          });
          expect(driftGateRejectedFromFacts(facts, floor)).toBe(drift < floor);
        }
      }
    }
  });

  it("fails closed when drift or spacing is unknown on a ranged venue", () => {
    const unknown = projectPoolFacts({ venue: "meteora-dlmm", binStep: 100 });
    expect(driftGateRejectedFromFacts(unknown, -5)).toBe(true);
    const noSpacing = projectPoolFacts({
      venue: "meteora-dlmm",
      netDriftBins: 5,
    });
    expect(driftGateRejectedFromFacts(noSpacing, -5)).toBe(true);
  });

  it("keeps quantized drift-gate behavior identical on existing makePool fixtures", () => {
    for (const drift of [-25, -10, -4, 0, 3, 12]) {
      const pool = makePool({ address: "PoolFactsGate111111111111111111111111111111" });
      const facts = buildQuantizedPoolFacts({
        poolAddress: pool.address,
        pool,
        metrics: metricsFor(pool),
        netDriftBins: drift,
      });
      const context = buildQuantizedPoolContext({
        pool: facts,
        policy: buildQuantizedDecisionPolicy({ maxNegativeDriftBins: -5 }),
      });
      expect(driftEnterGateRejected(context)).toBe(drift < -5);
    }
  });

  it("marks tick-venue bin utilization unknown instead of assuming bins", () => {
    const pool = makePool({ address: "PoolFactsTick11111111111111111111111111111" });
    const facts = buildQuantizedPoolFacts({
      venue: "orca-whirlpool" satisfies VenueId,
      poolAddress: pool.address,
      pool,
      metrics: metricsFor(pool),
    });
    expect(venueById("orca-whirlpool").hasBinUtilization).toBe(false);
    expect(facts.facts.binUtilizationPpm).toBeNull();
    expect(facts.known.binUtilization).toBe(false);
    expect(facts.facts.activeBinId).toBeNull();
  });
});
