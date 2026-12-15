import { describe, expect, it } from "vitest";
import type { VenuePositionRef } from "../engine/venue-model.js";
import {
  canClaimFeesSeparately,
  canRebalancePosition,
  requiresLockStateRead,
  validatePositionRef,
  validateVenueRange,
} from "../engine/venue-guards.js";

const POOL = "Pool1111111111111111111111111111111111111111";

describe("venue capability guards", () => {
  it("allows rebalance only on ranged + atomic venues", () => {
    expect(canRebalancePosition("meteora-dlmm")).toEqual({ allowed: true });
    expect(canRebalancePosition("orca-whirlpool")).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("no atomic"),
    });
    expect(canRebalancePosition("raydium-clmm")).toMatchObject({ allowed: false });
    for (const venue of ["raydium-cpmm", "raydium-amm-v4", "meteora-damm-v2"] as const) {
      expect(canRebalancePosition(venue)).toMatchObject({
        allowed: false,
        reason: expect.stringContaining("full-range"),
      });
    }
  });

  it("allows separate claims only on claimable-fee venues", () => {
    expect(canClaimFeesSeparately("meteora-dlmm")).toEqual({ allowed: true });
    expect(canClaimFeesSeparately("orca-whirlpool")).toEqual({ allowed: true });
    expect(canClaimFeesSeparately("meteora-damm-v2")).toEqual({ allowed: true });
    expect(canClaimFeesSeparately("raydium-cpmm")).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("embeds fees"),
    });
    expect(canClaimFeesSeparately("raydium-amm-v4")).toMatchObject({ allowed: false });
  });

  it("requires lock-state reads on venues with locks or vesting", () => {
    expect(requiresLockStateRead("meteora-dlmm")).toBe(true);
    expect(requiresLockStateRead("orca-whirlpool")).toBe(true);
    expect(requiresLockStateRead("meteora-damm-v2")).toBe(true);
    expect(requiresLockStateRead("raydium-clmm")).toBe(false);
    expect(requiresLockStateRead("raydium-cpmm")).toBe(false);
  });

  it("validates bin ranges", () => {
    expect(
      validateVenueRange("meteora-dlmm", { kind: "bins", lowerBinId: 10, upperBinId: 20 }),
    ).toEqual({ allowed: true });
    expect(
      validateVenueRange("meteora-dlmm", { kind: "bins", lowerBinId: 20, upperBinId: 20 }),
    ).toEqual({ allowed: true });
    expect(
      validateVenueRange("meteora-dlmm", { kind: "bins", lowerBinId: 21, upperBinId: 20 }),
    ).toMatchObject({ allowed: false });
    expect(
      validateVenueRange("meteora-dlmm", { kind: "bins", lowerBinId: 1.5, upperBinId: 20 }),
    ).toMatchObject({ allowed: false });
    expect(
      validateVenueRange("orca-whirlpool", { kind: "bins", lowerBinId: 1, upperBinId: 2 }),
    ).toMatchObject({ allowed: false, reason: expect.stringContaining("not a bin venue") });
  });

  it("validates tick ranges and tick-spacing alignment", () => {
    expect(
      validateVenueRange("orca-whirlpool", { kind: "ticks", lowerTick: -128, upperTick: 128 }, 64),
    ).toEqual({ allowed: true });
    expect(
      validateVenueRange("orca-whirlpool", { kind: "ticks", lowerTick: -100, upperTick: 128 }, 64),
    ).toMatchObject({ allowed: false, reason: expect.stringContaining("multiples") });
    expect(
      validateVenueRange("orca-whirlpool", { kind: "ticks", lowerTick: 1, upperTick: 2 }, 0),
    ).toMatchObject({ allowed: false, reason: expect.stringContaining("positive integer") });
    expect(
      validateVenueRange("raydium-clmm", { kind: "ticks", lowerTick: 5, upperTick: 5 }, 1),
    ).toMatchObject({ allowed: false });
    expect(
      validateVenueRange("raydium-clmm", { kind: "ticks", lowerTick: 1.5, upperTick: 5 }),
    ).toMatchObject({ allowed: false });
    expect(
      validateVenueRange("raydium-cpmm", { kind: "ticks", lowerTick: 1, upperTick: 2 }),
    ).toMatchObject({ allowed: false, reason: expect.stringContaining("not a tick venue") });
  });

  it("validates none/constant-product range compatibility", () => {
    expect(validateVenueRange("raydium-cpmm", { kind: "none" })).toEqual({ allowed: true });
    expect(validateVenueRange("meteora-damm-v2", { kind: "none" })).toEqual({ allowed: true });
    expect(validateVenueRange("meteora-dlmm", { kind: "none" })).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("range is required"),
    });
  });

  it("validates position reference kinds against the venue position model", () => {
    const accountRef: VenuePositionRef = {
      kind: "position-account",
      venue: "meteora-dlmm",
      poolAddress: POOL,
      positionPubKey: "Pos111",
    };
    const nftRef: VenuePositionRef = {
      kind: "position-nft",
      venue: "orca-whirlpool",
      poolAddress: POOL,
      positionPubKey: "Pos222",
      nftMint: "NftMint",
      nftTokenAccount: null,
    };
    const lpRef: VenuePositionRef = {
      kind: "fungible-lp",
      venue: "raydium-cpmm",
      poolAddress: POOL,
      positionId: "lp-raydium-cpmm-pool",
      lpMint: "LpMint",
      tokenAccount: null,
    };

    expect(validatePositionRef("meteora-dlmm", accountRef)).toEqual({ allowed: true });
    expect(validatePositionRef("orca-whirlpool", nftRef)).toEqual({ allowed: true });
    expect(validatePositionRef("raydium-cpmm", lpRef)).toEqual({ allowed: true });
    expect(validatePositionRef("orca-whirlpool", accountRef)).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("does not match"),
    });
    expect(validatePositionRef("meteora-dlmm", nftRef)).toMatchObject({ allowed: false });
    expect(validatePositionRef("raydium-clmm", lpRef)).toMatchObject({ allowed: false });
    expect(validatePositionRef("meteora-damm-v2", nftRef)).toMatchObject({ allowed: false });
    const wrongAccount: VenuePositionRef = { ...accountRef, venue: "raydium-cpmm" };
    const wrongNft: VenuePositionRef = { ...nftRef, venue: "meteora-dlmm" };
    const wrongLp: VenuePositionRef = { ...lpRef, venue: "raydium-clmm" };
    expect(validatePositionRef("raydium-cpmm", wrongAccount)).toMatchObject({ allowed: false });
    expect(validatePositionRef("meteora-dlmm", wrongNft)).toMatchObject({ allowed: false });
    expect(validatePositionRef("raydium-clmm", wrongLp)).toMatchObject({ allowed: false });
  });
});
