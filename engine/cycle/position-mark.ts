import type { PositionRecord } from "../db-service.js";
import { computeHodlValueUsd, quoteAdjustedUsdValue } from "../pnl.js";
import {
  poolQuotePriceUsd,
  positivePriceOrNull,
  type PoolSnapshot,
  type PoolState,
} from "../types.js";

/**
 * Position mark helpers extracted from `program.ts`.
 *
 * `estimatePositionValue` is the per-cycle heuristic mark used by the trailing
 * stop, IL dominance, dust exits and the portfolio value — not an oracle price.
 * It degrades to the deposited basis when entry legs are unknown (pre-v16 rows)
 * or the pool price is unusable, so a missing mark can never fabricate a gain.
 */

export function hasKnownEntryLegs(pos: PositionRecord, pool: PoolState): boolean {
  return (
    pos.entryPriceUsd != null &&
    pos.entryPriceUsd > 0 &&
    pos.entryAmountXUsd != null &&
    pos.entryAmountYUsd != null &&
    Number.isFinite(pos.entryAmountXUsd) &&
    Number.isFinite(pos.entryAmountYUsd) &&
    Number.isFinite(pool.currentPrice) &&
    pool.currentPrice > 0
  );
}

/**
 * Reprice a legacy (quote-units) HODL figure into USD (#325) so it stays
 * comparable to the quote-adjusted paper mark it is subtracted from (IL
 * dominance) or returned as (fallback mark). Legacy rows without a stamped
 * valuation anchor keep the exact legacy figure. After a rebalance the
 * anchor quote is the rebalance print's, so the entry-leg HODL scales from
 * there — the same approximation class as the entry-leg fallback itself.
 */
export function quoteAdjustedHodlUsd(
  pos: PositionRecord,
  pool: PoolState,
  hodlLegacyUsd: number,
): number {
  if (positivePriceOrNull(pos.valuationAnchorPriceUsd) === null) return hodlLegacyUsd;
  return quoteAdjustedUsdValue(
    hodlLegacyUsd,
    pos.valuationAnchorQuotePriceUsd,
    poolQuotePriceUsd(pool),
  );
}

export function estimatePositionValue(pos: PositionRecord, pool: PoolState): number {
  if (!hasKnownEntryLegs(pos, pool)) return pos.depositedUsd;
  // SAFETY: hasKnownEntryLegs proved every leg non-null; the ?? 0 legs are dead
  // fallbacks that keep the typechecker honest without narrowing assertions.
  const hodlLegacy = computeHodlValueUsd(
    pos.entryAmountXUsd ?? 0,
    pos.entryAmountYUsd ?? 0,
    pos.entryPriceUsd ?? 0,
    pool.currentPrice,
  );
  const hodl = hodlLegacy === null ? null : quoteAdjustedHodlUsd(pos, pool, hodlLegacy);
  if (hodl !== null && Number.isFinite(hodl) && hodl > 0) return hodl;
  return pos.depositedUsd;
}

/**
 * Price of one bin from a snapshot's active price: bins step geometrically by
 * `1 + binStep/1e4`. Used only to place the `E`/`C` markers on a range bar.
 */
export function binPriceFromSnapshot(
  snapshot: Pick<PoolSnapshot, "currentPrice" | "activeBinId" | "binStep">,
  binId: number,
): number | null {
  if (!Number.isFinite(snapshot.currentPrice) || snapshot.currentPrice <= 0) return null;
  if (!Number.isFinite(snapshot.binStep) || snapshot.binStep <= 0) return null;
  if (!Number.isInteger(snapshot.activeBinId) || !Number.isInteger(binId)) return null;
  return (
    snapshot.currentPrice * Math.pow(1 + snapshot.binStep / 10_000, binId - snapshot.activeBinId)
  );
}
