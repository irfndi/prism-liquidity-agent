import { describe, expect, it } from "vitest";
import { venueById } from "../engine/venue.js";
import type { VenuePoolSnapshot } from "../engine/venue-model.js";
import {
  computeConstantProductPaperMark,
  paperFeeAccrualIsClaimable,
  venuePositionInRange,
} from "../engine/venue-paper.js";

function baseSnapshot(venue: VenuePoolSnapshot["venue"]): VenuePoolSnapshot {
  return {
    venue,
    poolAddress: "Pool1111111111111111111111111111111111111111",
    programId: venueById(venue).programId,
    tokenX: { mint: "MintX", symbol: "X", decimals: 9, priceUsd: 2 },
    tokenY: { mint: "MintY", symbol: "Y", decimals: 6, priceUsd: 1 },
    tvlUsd: 100_000,
    volume24hUsd: 50_000,
    fees24hUsd: 500,
    aprPct: 50,
    feeRatePpm: 2500,
    statsSource: "raydium-api-v3",
    safety: {
      blacklisted: null,
      verifiedX: null,
      verifiedY: null,
      freezeDisabledX: null,
      freezeDisabledY: null,
      hasWarning: null,
    },
    liquidity: {
      kind: "constant-product",
      reserveXAtomic: "1000000000000",
      reserveYAtomic: "2000000000",
      lpSupplyAtomic: "1000",
      feeBps: 25,
      status: null,
      locked: null,
    },
    warnings: [],
    observedAt: 1_700_000_000_000,
    source: "test",
  };
}

describe("venue paper helpers", () => {
  it("evaluates in-range for constant-product, bin, and tick venues", () => {
    expect(venuePositionInRange(baseSnapshot("raydium-cpmm"), { kind: "none" })).toBe(true);
    expect(
      venuePositionInRange(baseSnapshot("raydium-cpmm"), {
        kind: "bins",
        lowerBinId: 1,
        upperBinId: 2,
      }),
    ).toBeNull();

    const dlmm = {
      ...baseSnapshot("meteora-dlmm"),
      liquidity: { kind: "bins" as const, activeBinId: 10, binStep: 20, reservesKnown: true },
    };
    expect(venuePositionInRange(dlmm, { kind: "bins", lowerBinId: 10, upperBinId: 12 })).toBe(true);
    expect(venuePositionInRange(dlmm, { kind: "bins", lowerBinId: 11, upperBinId: 12 })).toBe(
      false,
    );
    expect(venuePositionInRange(dlmm, { kind: "ticks", lowerTick: 1, upperTick: 2 })).toBeNull();
    const dlmmUnknownLiquidity = {
      ...baseSnapshot("meteora-dlmm"),
      liquidity: { kind: "unknown" as const, reason: "reserves unavailable" },
    };
    expect(
      venuePositionInRange(dlmmUnknownLiquidity, { kind: "bins", lowerBinId: 1, upperBinId: 2 }),
    ).toBeNull();

    const orca = {
      ...baseSnapshot("orca-whirlpool"),
      liquidity: {
        kind: "ticks" as const,
        currentTick: 100,
        tickSpacing: 64,
        sqrtPriceX64: "18446744073709551616",
        activeLiquidity: "1000",
        feeTierPpm: 3000,
        adaptiveFee: false,
      },
    };
    expect(venuePositionInRange(orca, { kind: "ticks", lowerTick: 100, upperTick: 200 })).toBe(
      true,
    );
    expect(venuePositionInRange(orca, { kind: "ticks", lowerTick: 200, upperTick: 300 })).toBe(
      false,
    );
    expect(venuePositionInRange(orca, { kind: "none" })).toBeNull();
    expect(
      venuePositionInRange(
        { ...baseSnapshot("orca-whirlpool"), liquidity: { kind: "unknown", reason: "no ticks" } },
        { kind: "ticks", lowerTick: 1, upperTick: 2 },
      ),
    ).toBeNull();
  });

  it("values a constant-product LP position and rejects unknown inputs", () => {
    const snap = baseSnapshot("raydium-cpmm");
    // share = 100/1000 = 0.1; reserves = 1000 X ($2) + 2000 Y ($1) = $4000 pool -> $400.
    const mark = computeConstantProductPaperMark(snap, 100n);
    expect(mark.known).toBe(true);
    if (!mark.known) return;
    expect(mark.share).toBeCloseTo(0.1, 12);
    expect(mark.valueUsd).toBeCloseTo(400, 6);

    expect(computeConstantProductPaperMark(baseSnapshot("meteora-dlmm"), 100n)).toMatchObject({
      known: false,
      reason: expect.stringContaining("not constant-product"),
    });
    expect(computeConstantProductPaperMark(baseSnapshot("orca-whirlpool"), 100n)).toMatchObject({
      known: false,
    });

    const missingReserves = {
      ...snap,
      liquidity: {
        kind: "constant-product" as const,
        reserveXAtomic: null,
        reserveYAtomic: "1",
        lpSupplyAtomic: "1",
        feeBps: 25,
        status: null,
        locked: null,
      },
    };
    expect(computeConstantProductPaperMark(missingReserves, 100n)).toMatchObject({
      known: false,
      reason: expect.stringContaining("reserves or LP supply"),
    });

    const missingDecimals = {
      ...snap,
      tokenX: { ...snap.tokenX, decimals: null },
    };
    expect(computeConstantProductPaperMark(missingDecimals, 100n)).toMatchObject({
      known: false,
      reason: expect.stringContaining("decimals"),
    });

    const missingPrice = {
      ...snap,
      tokenY: { ...snap.tokenY, priceUsd: null },
    };
    expect(computeConstantProductPaperMark(missingPrice, 100n)).toMatchObject({
      known: false,
      reason: expect.stringContaining("valuation inputs"),
    });
  });

  it("distinguishes claimable-fee venues from embedded-fee LP venues", () => {
    expect(paperFeeAccrualIsClaimable("meteora-dlmm")).toBe(true);
    expect(paperFeeAccrualIsClaimable("orca-whirlpool")).toBe(true);
    expect(paperFeeAccrualIsClaimable("meteora-damm-v2")).toBe(true);
    expect(paperFeeAccrualIsClaimable("raydium-cpmm")).toBe(false);
    expect(paperFeeAccrualIsClaimable("raydium-amm-v4")).toBe(false);
  });
});
