/**
 * Pure venue-aware paper helpers.
 *
 * Read-only and fail-closed: fee accounting is read from the venue's declared
 * capability, so a caller never credits a separate paper fee claim for venues
 * that already accrue fees inside LP redemption value.
 */
import type { VenueId } from "./venue.js";
import { venueById } from "./venue.js";

/** True when paper fee accrual should be recorded as a separate claim. */
export function paperFeeAccrualIsClaimable(venue: VenueId): boolean {
  return venueById(venue).feeAccounting === "claimable-fees";
}
