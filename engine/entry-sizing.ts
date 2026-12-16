/**
 * Pure entry-size math, extracted verbatim from the ENTER slot in
 * engine/program.ts so both the normal entry path and the opt-in
 * idle-capital redeploy pass share one source of truth.
 */

/** Fraction of the wallet balance the conservative entry size may use. */
export const ENTRY_SIZE_WALLET_FRACTION = 0.5;
/** Target USD split for two-sided entries: 50% base token X, 50% quote token Y. */
export const TWO_SIDED_ENTRY_LEG_SPLIT_PCT = 0.5;

/**
 * 50:50 spot/base (quote/base) allocation target for two-sided entries.
 * Used by both the live adapter (requested leg atomics + reported USD legs)
 * and the paper executor (recorded entry legs), so the target stays identical
 * across execution paths. Single-sided funding fallback is resolved BEFORE
 * this split (one leg missing → full size in the held leg) and is untouched.
 */
export interface TwoSidedEntryLegSplit {
  readonly xUsd: number;
  readonly yUsd: number;
}

export function splitTwoSidedEntryLegsUsd(positionSizeUsd: number): TwoSidedEntryLegSplit {
  if (!Number.isFinite(positionSizeUsd) || positionSizeUsd <= 0) {
    return { xUsd: 0, yUsd: 0 };
  }
  const xUsd = positionSizeUsd * TWO_SIDED_ENTRY_LEG_SPLIT_PCT;
  return { xUsd, yUsd: positionSizeUsd - xUsd };
}
/** Fraction of pool TVL the conservative entry size may use. */
export const ENTRY_SIZE_TVL_FRACTION = 0.005;
/** Hard dollar ceiling on a normal (conservative) entry. */
export const ENTRY_SIZE_CAP_USD = 500;
/** Minimum entry size worth submitting, normal and redeploy paths alike. */
export const ENTRY_SIZE_FLOOR_USD = 10;

/**
 * AX-X min-ticket expectancy guard (`MIN_ENTRY_SIZE_USD`, default 0 = off):
 * a finalized entry size that is positive but below the configured minimum
 * is SKIPPED, never raised to meet the floor (raising could breach the
 * wallet/TVL/allocation caps that produced the small size). On-chain
 * taxonomy (984 closes, Jun–Dec 2026): sub-$10 tickets ran PF 0.58 and
 * $10–25 ran PF 0.77, while $25–100 ran PF 1.03 — dust tickets burn round-
 * trip cost without covering it. Only a positive finite size below a
 * positive finite minimum trips; 0 = disabled preserves legacy behavior.
 */
export function isBelowMinTicket(
  sizeUsd: number | undefined,
  minTicketUsd: number | undefined,
): boolean {
  if (sizeUsd === undefined || minTicketUsd === undefined) return false;
  if (!Number.isFinite(sizeUsd) || !Number.isFinite(minTicketUsd)) return false;
  if (sizeUsd <= 0 || minTicketUsd <= 0) return false;
  return sizeUsd < minTicketUsd;
}

/**
 * Effective smallest submittable size: the dust floor raised by the
 * min-ticket when enabled. Used as the shrink floor for SOL-budget resizes
 * so a resize can never land below the min ticket after the gate passed.
 */
export function effectiveMinEntrySizeUsd(
  entrySizeFloorUsd: number,
  minTicketUsd: number | undefined,
): number {
  const base = Number.isFinite(entrySizeFloorUsd) && entrySizeFloorUsd > 0 ? entrySizeFloorUsd : 0;
  const min =
    minTicketUsd !== undefined && Number.isFinite(minTicketUsd) && minTicketUsd > 0
      ? minTicketUsd
      : 0;
  return Math.max(base, min);
}

function nonNegativeFinite(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Effective min-ticket floor: max(static MIN_ENTRY_SIZE_USD, equity ×
 * MIN_ENTRY_SIZE_PCT). The percentage term keeps the floor proportional to
 * fund growth; 0/absent pct preserves the static behavior exactly.
 */
export function dynamicMinEntrySizeUsd(input: {
  readonly equityUsd: number | null | undefined;
  readonly minEntrySizeUsd?: number | null | undefined;
  readonly minEntrySizePct?: number | null | undefined;
}): number {
  const staticMin = nonNegativeFinite(input.minEntrySizeUsd);
  const pct = nonNegativeFinite(input.minEntrySizePct);
  const equity = nonNegativeFinite(input.equityUsd);
  const dynamicMin = pct > 0 && equity > 0 ? equity * pct : 0;
  return Math.max(staticMin, dynamicMin);
}

/**
 * Effective max-ticket ceiling: min(static MAX_ENTRY_SIZE_USD, equity ×
 * MAX_ENTRY_SIZE_PCT). The static value remains an absolute safety ceiling;
 * 0/absent pct preserves the static behavior exactly.
 */
export function dynamicMaxEntrySizeUsd(input: {
  readonly equityUsd: number | null | undefined;
  readonly maxEntrySizeUsd: number;
  readonly maxEntrySizePct?: number | null | undefined;
}): number {
  const staticMax =
    Number.isFinite(input.maxEntrySizeUsd) && input.maxEntrySizeUsd > 0
      ? input.maxEntrySizeUsd
      : ENTRY_SIZE_CAP_USD;
  const pct = nonNegativeFinite(input.maxEntrySizePct);
  const equity = nonNegativeFinite(input.equityUsd);
  const dynamicMax = pct > 0 && equity > 0 ? equity * pct : Number.POSITIVE_INFINITY;
  return Math.min(staticMax, dynamicMax);
}

export interface EntrySizeInput {
  readonly walletBalanceUsd: number;
  readonly tvlUsd: number;
  /** Hard dollar ceiling on the entry; defaults to ENTRY_SIZE_CAP_USD. */
  readonly maxSizeUsd?: number | undefined;
  /** Dust floor; defaults to ENTRY_SIZE_FLOOR_USD ($10). Micro profiles pass
   *  the configured ENTRY_SIZE_FLOOR_USD so the floor follows the profile. */
  readonly floorUsd?: number | undefined;
}

/**
 * Conservative base entry size: the tightest of half the wallet balance,
 * 0.5% of pool TVL, and the ceiling (ENTRY_SIZE_CAP_USD by default, or the
 * caller's `maxSizeUsd`), floored at the dust floor — except the floor is
 * itself capped by the wallet/TVL shares, so a wallet that cannot fund the
 * floor sizes at what it CAN fund (often 0) and lets the downstream dust
 * gates reject, instead of fabricating an unfundable $10. The wider
 * redeploy size is computed separately (see computeIdleRedeploySizeUsd)
 * and still re-capped by every risk gate downstream.
 */
export function computeEntrySizeUsd(input: EntrySizeInput): number {
  const walletHalfUsd = input.walletBalanceUsd * ENTRY_SIZE_WALLET_FRACTION;
  const tvlShareUsd = input.tvlUsd * ENTRY_SIZE_TVL_FRACTION;
  const maxPositionSize = Math.min(
    walletHalfUsd,
    tvlShareUsd,
    input.maxSizeUsd ?? ENTRY_SIZE_CAP_USD,
  );
  // The floor must never fabricate size the caps cannot fund: the old
  // unconditional $10 floor sized a $10 entry on an $8 wallet (125% of
  // wallet), which then churned risk-gate dust rejections forever. The
  // floor is itself capped by the wallet/TVL shares; what remains below
  // the dust floor is rejected downstream instead of being invented here.
  const floorUsd = Math.min(input.floorUsd ?? ENTRY_SIZE_FLOOR_USD, walletHalfUsd, tvlShareUsd);
  return Math.max(maxPositionSize, floorUsd, 0);
}

export interface IdleRedeploySizeInput {
  /** Idle capital detected this cycle (USDC wallet balance live; undeployed paper seed). */
  readonly idleCapitalUsd: number;
  /** Portfolio value = wallet + open positions, as sized by the risk gates. */
  readonly portfolioValueUsd: number;
  /** MAX_PER_POOL_ALLOCATION_PCT — the redeploy size never exceeds this share. */
  readonly maxPerPoolAllocationPct: number;
  /** IDLE_REDEPLOY_MAX_SIZE_USD — the configured hard ceiling on one redeploy. */
  readonly maxSizeUsd: number;
}

/**
 * Wider idle-capital deployment size proposed by the redeploy pass: half the
 * idle capital, bounded by the per-pool allocation share of the portfolio and
 * the configured idle-redeploy ceiling, floored at 0 (the pass applies the
 * shared $10 floor before dispatching). This is the "larger than the
 * conservative default" size; evaluatePerPoolAllocation and risk gate 6
 * re-cap it to the pool's real remaining headroom before execution, so it
 * widens the CEILING without ever breaching a cap.
 */
export function computeIdleRedeploySizeUsd(input: IdleRedeploySizeInput): number {
  return Math.max(
    Math.min(
      input.idleCapitalUsd * ENTRY_SIZE_WALLET_FRACTION,
      input.portfolioValueUsd * input.maxPerPoolAllocationPct,
      input.maxSizeUsd,
    ),
    0,
  );
}
