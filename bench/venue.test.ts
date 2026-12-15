import { describe, expect, it } from "vitest";
import { VENUE_CAPABILITIES, venueById, venueByProgramId } from "../engine/venue.js";

describe("venue capability registry", () => {
  it("registers exactly the seven planned venues, each with a distinct program ID", () => {
    const ids = VENUE_CAPABILITIES.map((venue) => venue.id);
    expect(ids).toEqual([
      "meteora-dlmm",
      "meteora-dlmm-pro",
      "raydium-amm-v4",
      "raydium-cpmm",
      "raydium-clmm",
      "orca-whirlpool",
      "meteora-damm-v2",
    ]);
    expect(new Set(VENUE_CAPABILITIES.map((venue) => venue.programId)).size).toBe(
      VENUE_CAPABILITIES.length,
    );
  });

  it("resolves every venue id to the same capability record", () => {
    for (const venue of VENUE_CAPABILITIES) {
      expect(venueById(venue.id)).toBe(venue);
    }
  });

  it("resolves every program ID and fails closed on unknown program IDs", () => {
    for (const venue of VENUE_CAPABILITIES) {
      expect(venueByProgramId(venue.programId)).toBe(venue);
    }
    expect(venueByProgramId("")).toBeNull();
    expect(venueByProgramId("UnknownProgram111111111111111111111111111111")).toBeNull();
    expect(venueByProgramId(` ${venueById("meteora-dlmm").programId}`)).toBeNull();
  });

  it("keeps DLMM-only capabilities off every other venue", () => {
    for (const venue of VENUE_CAPABILITIES) {
      const isDlmm = venue.id === "meteora-dlmm";
      expect(venue.hasBinUtilization).toBe(isDlmm);
      expect(venue.atomicRebalance).toBe(isDlmm);
      expect(venue.safetySource === "meteora-datapi").toBe(isDlmm);
      expect(venue.pricingModel === "bins").toBe(isDlmm);
      expect(venue.positionModel === "position-account").toBe(isDlmm);
    }
  });

  it("marks constant-product LP-token venues as embedded-fee, full-range, fungible", () => {
    for (const id of ["raydium-amm-v4", "raydium-cpmm"] as const) {
      const venue = venueById(id);
      expect(venue.pricingModel).toBe("constant-product");
      expect(venue.positionModel).toBe("fungible-lp");
      expect(venue.feeAccounting).toBe("embedded-in-lp");
      expect(venue.ranged).toBe(false);
      expect(venue.hasClaimableRewards).toBe(false);
    }
  });

  it("distinguishes ranged NFT venues from DAMM v2 and lock capability", () => {
    for (const id of ["raydium-clmm", "orca-whirlpool", "meteora-dlmm-pro"] as const) {
      const venue = venueById(id);
      expect(venue.pricingModel).toBe("concentrated-ticks");
      expect(venue.positionModel).toBe("position-nft");
      expect(venue.feeAccounting).toBe("claimable-fees");
      expect(venue.ranged).toBe(true);
      expect(venue.hasClaimableRewards).toBe(true);
    }
    expect(venueById("meteora-dlmm").supportsLockOrVesting).toBe(true);
    expect(venueById("meteora-dlmm-pro").supportsLockOrVesting).toBe(true);
    expect(venueById("orca-whirlpool").supportsLockOrVesting).toBe(true);
    expect(venueById("raydium-clmm").supportsLockOrVesting).toBe(false);
    const damm = venueById("meteora-damm-v2");
    expect(damm.pricingModel).toBe("constant-product");
    expect(damm.positionModel).toBe("position-nft");
    expect(damm.feeAccounting).toBe("claimable-fees");
    expect(damm.ranged).toBe(false);
    expect(damm.supportsLockOrVesting).toBe(true);
    expect(damm.hasClaimableRewards).toBe(true);
  });
});
