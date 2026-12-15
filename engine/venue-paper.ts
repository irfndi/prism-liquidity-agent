/**
 * Pure venue-aware paper helpers (milestone M3 seam of docs/plan/
 * 2026-12-15-multi-venue-expansion.md).
 *
 * Read-only and fail-closed: unknown liquidity/prices return an explicit
 * "unknown" result (never a fabricated mark). Constant-product marks include
 * accrued fees inside LP redemption value, so callers must not also credit a
 * separate paper fee claim for those venues.
 */
import type { VenueId } from "./venue.js";
import { venueById } from "./venue.js";
import type { VenuePoolSnapshot, VenueRange } from "./venue-model.js";
import { parseAtomicOrNull } from "./venue-model.js";
import { isTickInRange, valueConstantProductLpPosition } from "./venue-math.js";

/**
 * Whether the position's range is currently earning fees:
 * - constant-product venues: always in range when given `kind: "none"`.
 * - bin venues: active bin inside [lowerBinId, upperBinId] inclusive.
 * - tick venues: lowerTick <= currentTick < upperTick.
 * Unknown or mismatched range/liquidity shapes return null (unknown).
 */
export function venuePositionInRange(
  snapshot: VenuePoolSnapshot,
  range: VenueRange,
): boolean | null {
  const capabilities = venueById(snapshot.venue);
  if (!capabilities.ranged) {
    return range.kind === "none" ? true : null;
  }
  if (capabilities.pricingModel === "bins") {
    if (range.kind !== "bins" || snapshot.liquidity.kind !== "bins") return null;
    return (
      snapshot.liquidity.activeBinId >= range.lowerBinId &&
      snapshot.liquidity.activeBinId <= range.upperBinId
    );
  }
  if (snapshot.liquidity.kind !== "ticks" || range.kind !== "ticks") return null;
  return isTickInRange(snapshot.liquidity.currentTick, range.lowerTick, range.upperTick);
}

export type VenuePaperMarkResult =
  | { readonly known: true; readonly valueUsd: number; readonly share: number }
  | { readonly known: false; readonly reason: string };

function parseReserves(snapshot: VenuePoolSnapshot): {
  readonly reserveX: bigint;
  readonly reserveY: bigint;
  readonly lpSupply: bigint;
} | null {
  const liquidity = snapshot.liquidity;
  if (liquidity.kind !== "constant-product") return null;
  const reserveX = parseAtomicOrNull(liquidity.reserveXAtomic);
  const reserveY = parseAtomicOrNull(liquidity.reserveYAtomic);
  const lpSupply = parseAtomicOrNull(liquidity.lpSupplyAtomic);
  if (reserveX === null || reserveY === null || lpSupply === null) return null;
  return { reserveX, reserveY, lpSupply };
}

/**
 * Constant-product paper position mark from on-chain reserves × LP share.
 * Returns unknown for non-constant-product venues or missing inputs; the value
 * includes embedded accrued fees.
 */
export function computeConstantProductPaperMark(
  snapshot: VenuePoolSnapshot,
  lpAmountAtomic: bigint,
): VenuePaperMarkResult {
  const capabilities = venueById(snapshot.venue);
  if (capabilities.pricingModel !== "constant-product") {
    return {
      known: false,
      reason: `${snapshot.venue} is not constant-product; use its venue-specific position math`,
    };
  }
  const reserves = parseReserves(snapshot);
  if (reserves === null) {
    return { known: false, reason: "constant-product reserves or LP supply unavailable" };
  }
  const decimalsX = snapshot.tokenX.decimals;
  const decimalsY = snapshot.tokenY.decimals;
  if (decimalsX === null || decimalsY === null) {
    return { known: false, reason: "token decimals unavailable" };
  }
  const valuation = valueConstantProductLpPosition({
    lpAmountAtomic,
    lpSupplyAtomic: reserves.lpSupply,
    reserveXAtomic: reserves.reserveX,
    reserveYAtomic: reserves.reserveY,
    decimalsX,
    decimalsY,
    priceXUsd: snapshot.tokenX.priceUsd,
    priceYUsd: snapshot.tokenY.priceUsd,
  });
  if (valuation === null) {
    return { known: false, reason: "valuation inputs missing or invalid (prices/supply)" };
  }
  return { known: true, valueUsd: valuation.valueUsd, share: valuation.share };
}

/** True when paper fee accrual should be recorded as a separate claim. */
export function paperFeeAccrualIsClaimable(venue: VenueId): boolean {
  return venueById(venue).feeAccounting === "claimable-fees";
}
