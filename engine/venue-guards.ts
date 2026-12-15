/**
 * Pure venue capability guards (milestone M2 seam, docs/plan/
 * 2026-12-15-multi-venue-expansion.md).
 *
 * Every guard fails closed: a venue that lacks the capability rejects the
 * action with a reason instead of approximating DLMM semantics (no fake bin
 * ranges, no fee claims on embedded-fee LP tokens, no rebalance on a
 * non-atomic venue). Nothing here executes or signs transactions.
 */
import type { VenueId } from "./venue.js";
import { venueById } from "./venue.js";
import type { VenuePositionRef, VenueRange } from "./venue-model.js";

export type VenueGuardResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

function allowed(): VenueGuardResult {
  return { allowed: true };
}

function denied(reason: string): VenueGuardResult {
  return { allowed: false, reason };
}

/** True only when the venue preserves position identity across a rebalance. */
export function canRebalancePosition(venue: VenueId): VenueGuardResult {
  const capabilities = venueById(venue);
  if (!capabilities.ranged) {
    return denied(`${venue} is full-range (constant-product); no rebalance is defined`);
  }
  if (!capabilities.atomicRebalance) {
    return denied(
      `${venue} has no atomic same-position rebalance; close+reopen changes position identity`,
    );
  }
  return allowed();
}

/** True only when fees are claimed separately from principal (not embedded). */
export function canClaimFeesSeparately(venue: VenueId): VenueGuardResult {
  const capabilities = venueById(venue);
  return capabilities.feeAccounting === "claimable-fees"
    ? allowed()
    : denied(`${venue} embeds fees in LP token redemption value; fee claims must not be credited`);
}

/** A venue capable of locks/vesting requires the caller to read position lock state. */
export function requiresLockStateRead(venue: VenueId): boolean {
  return venueById(venue).supportsLockOrVesting;
}

function integer(value: number): boolean {
  return Number.isInteger(value) && Number.isFinite(value);
}

function validateBinsRange(range: Extract<VenueRange, { kind: "bins" }>): VenueGuardResult {
  if (!integer(range.lowerBinId) || !integer(range.upperBinId)) {
    return denied("bin range bounds must be integers");
  }
  if (range.upperBinId <= range.lowerBinId) {
    return denied("bin range must satisfy upperBinId > lowerBinId");
  }
  return allowed();
}

function validateTicksRange(
  range: Extract<VenueRange, { kind: "ticks" }>,
  tickSpacing: number | undefined,
): VenueGuardResult {
  if (!integer(range.lowerTick) || !integer(range.upperTick)) {
    return denied("tick range bounds must be integers");
  }
  if (range.upperTick <= range.lowerTick) {
    return denied("tick range must satisfy upperTick > lowerTick");
  }
  if (tickSpacing !== undefined) {
    if (!integer(tickSpacing) || tickSpacing <= 0) {
      return denied("tickSpacing must be a positive integer");
    }
    if (range.lowerTick % tickSpacing !== 0 || range.upperTick % tickSpacing !== 0) {
      return denied("tick range bounds must be multiples of tickSpacing");
    }
  }
  return allowed();
}

/**
 * Validate a venue-shaped range against the venue's pricing model (and tick
 * spacing when supplied). Rejects cross-venue range kinds (e.g. bins on
 * Whirlpool, none on a ranged venue).
 */
export function validateVenueRange(
  venue: VenueId,
  range: VenueRange,
  tickSpacing?: number,
): VenueGuardResult {
  const capabilities = venueById(venue);
  switch (range.kind) {
    case "bins":
      if (capabilities.pricingModel !== "bins") {
        return denied(`${venue} is not a bin venue; bin ranges are invalid`);
      }
      return validateBinsRange(range);
    case "ticks":
      if (capabilities.pricingModel !== "concentrated-ticks") {
        return denied(`${venue} is not a tick venue; tick ranges are invalid`);
      }
      return validateTicksRange(range, tickSpacing);
    case "none":
      if (capabilities.pricingModel !== "constant-product") {
        return denied(`${venue} is a ranged venue; a range is required`);
      }
      return allowed();
  }
}

/** Validate that a position reference kind matches its venue's position model. */
export function validatePositionRef(venue: VenueId, reference: VenuePositionRef): VenueGuardResult {
  if (reference.venue !== venue) {
    return denied(`position reference venue ${reference.venue} does not match ${venue}`);
  }
  const positionModel = venueById(venue).positionModel;
  if (reference.kind === "position-account" && positionModel !== "position-account") {
    return denied(`${venue} does not use position accounts`);
  }
  if (reference.kind === "position-nft" && positionModel !== "position-nft") {
    return denied(`${venue} does not use position NFTs`);
  }
  if (reference.kind === "fungible-lp" && positionModel !== "fungible-lp") {
    return denied(`${venue} does not use fungible LP tokens`);
  }
  return allowed();
}
