/**
 * Pure entry-size math, extracted verbatim from the ENTER slot in
 * engine/program.ts so both the normal entry path and the opt-in
 * idle-capital redeploy pass share one source of truth.
 */
import { assertValidEntrySizeOutput } from "./invariants.js";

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
interface TwoSidedEntryLegSplit {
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
/**
 * Fallback dollar ceiling for a normal (conservative) entry when the caller
 * supplies no configured cap. Kept at the historic $500 so a caller without
 * config behaves exactly as before; the CONFIGURED ceiling is
 * `MAX_ENTRY_SIZE_USD`, whose shipped default is the absolute clamp below.
 */
export const ENTRY_SIZE_CAP_USD = 500;
/**
 * The ONE flat number in the sizing path: the absolute per-ticket clamp that
 * no configured percentage can cross. Every operating ceiling is now a
 * fraction of live equity (`MAX_ENTRY_SIZE_PCT`, `CAPITAL_PER_POSITION_PCT`),
 * so this exists solely to bound a pathological input — a mis-set percentage
 * or a bad equity read — rather than to size anything at a normal book.
 *
 * $10,000 is ~100x the largest ticket this engine has ever measured on-chain
 * and binds only once a 10%-of-equity ceiling exceeds it, i.e. above a $100k
 * book. Raising it is the operator's explicit choice; no percentage can.
 */
export const MAX_TICKET_ABSOLUTE_USD = 10_000;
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

/**
 * Effective ceiling for a lane-specific dollar cap (launch position, idle
 * redeploy, mint-authority runner): min(static cap, equity x pct). The static
 * cap stays the lane's deliberate smaller-bet choice; the percentage form lets
 * it track equity instead of freezing at a dollar amount, and 0/absent pct
 * preserves the static behaviour exactly.
 */
export function dynamicLaneMaxUsd(input: {
  readonly equityUsd: number | null | undefined;
  readonly staticUsd: number | null | undefined;
  readonly pct?: number | null | undefined;
}): number {
  const staticUsd = nonNegativeFinite(input.staticUsd);
  const pct = nonNegativeFinite(input.pct);
  const equity = nonNegativeFinite(input.equityUsd);
  const scaled = pct > 0 && equity > 0 ? equity * pct : Number.POSITIVE_INFINITY;
  return Math.min(staticUsd, scaled);
}

function validFraction(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

interface EntrySizeInput {
  readonly walletBalanceUsd: number;
  readonly tvlUsd: number;
  /** Hard dollar ceiling on the entry; defaults to ENTRY_SIZE_CAP_USD. */
  readonly maxSizeUsd?: number | undefined;
  /** Dust floor; defaults to ENTRY_SIZE_FLOOR_USD ($10). Micro profiles pass
   *  the configured ENTRY_SIZE_FLOOR_USD so the floor follows the profile. */
  readonly floorUsd?: number | undefined;
  /** Override for ENTRY_SIZE_WALLET_FRACTION (default 0.5). */
  readonly walletFraction?: number | undefined;
  /** Override for ENTRY_SIZE_TVL_FRACTION (default 0.005). */
  readonly tvlFraction?: number | undefined;
}

/**
 * Conservative base entry size: the tightest of walletFraction × wallet
 * balance, tvlFraction × pool TVL, and the ceiling (ENTRY_SIZE_CAP_USD by
 * default, or the caller's `maxSizeUsd`), floored at the dust floor — except
 * the floor is itself capped by the wallet/TVL shares, so a wallet that cannot
 * fund the floor sizes at what it CAN fund (often 0) and lets the downstream
 * dust gates reject, instead of fabricating an unfundable $10. The wider
 * redeploy size is computed separately (see computeIdleRedeploySizeUsd) and
 * still re-capped by every risk gate downstream.
 */
export function computeEntrySizeUsd(input: EntrySizeInput): number {
  const walletFraction = validFraction(input.walletFraction)
    ? input.walletFraction
    : ENTRY_SIZE_WALLET_FRACTION;
  const tvlFraction = validFraction(input.tvlFraction)
    ? input.tvlFraction
    : ENTRY_SIZE_TVL_FRACTION;
  const walletHalfUsd = input.walletBalanceUsd * walletFraction;
  const tvlShareUsd = input.tvlUsd * tvlFraction;
  const maxSizeUsd = input.maxSizeUsd ?? ENTRY_SIZE_CAP_USD;
  const maxPositionSize = Math.min(walletHalfUsd, tvlShareUsd, maxSizeUsd);
  // The floor must never fabricate size the caps cannot fund: the old
  // unconditional $10 floor sized a $10 entry on an $8 wallet (125% of
  // wallet), which then churned risk-gate dust rejections forever. The
  // floor is itself capped by the wallet/TVL shares; what remains below
  // the dust floor is rejected downstream instead of being invented here.
  // It is also bounded by `maxPositionSize`: an inverted floor > maxSizeUsd
  // (a misconfigured micro profile) must never return above the hard cap —
  // the result stays capped and lets `[min-ticket]` skip it fail-closed.
  const floorUsd = Math.min(input.floorUsd ?? ENTRY_SIZE_FLOOR_USD, maxPositionSize);
  const sizeUsd = Math.max(maxPositionSize, floorUsd, 0);
  assertValidEntrySizeOutput(sizeUsd, maxSizeUsd, { fn: "computeEntrySizeUsd" });
  return sizeUsd;
}

interface SlotAwareEntrySizeInput {
  readonly walletBalanceUsd: number;
  /** Liquid USD held back for gas/reserve and never deployable. */
  readonly gasReserveUsd?: number | null | undefined;
  /** Remaining portfolio slots (MAX_OPEN_POSITIONS − open positions). */
  readonly remainingSlots: number;
  /** Effective minimum ticket; slots below this are never opened. */
  readonly minTicketUsd: number;
  /** Hard USD ceiling on one entry. */
  readonly maxEntryUsd: number;
  /** Remaining per-pool allocation headroom in USD (optional = unbounded). */
  readonly maxPoolAllocationUsd?: number | null | undefined;
  /** Explicit TVL cap in USD (optional = unbounded). Wins over poolTvlUsd × tvlFraction. */
  readonly tvlCapUsd?: number | null | undefined;
  /** Pool TVL in USD, paired with `tvlFraction` to derive the TVL cap. */
  readonly poolTvlUsd?: number | null | undefined;
  /** Override for ENTRY_SIZE_TVL_FRACTION (default 0.005) applied to `poolTvlUsd`. */
  readonly tvlFraction?: number | undefined;
}

function finiteNonNegativeOrInfinity(value: number | null | undefined): number {
  // Absent caps mean unbounded; invalid caps (NaN, -Infinity) fail closed to 0
  // instead of silently widening the entry.
  if (value == null) return Number.POSITIVE_INFINITY;
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, value);
}

/**
 * Equal-slot small-equity sizing. The legacy wallet-fraction formula halves
 * the wallet per entry, so on small accounts sequential entries starve later
 * slots (`$110 / 3 slots / $25 min` used to propose `$44, $33, $16.50 skipped`).
 * Here the spendable wallet is divided evenly across the slots it can actually
 * fund, then capped by per-pool allocation, TVL share and the entry ceiling:
 *
 *   spendable   = max(0, walletBalanceUsd − gasReserveUsd)
 *   slotsToFill = min(remainingSlots, floor(spendable / minTicketUsd))
 *   slotBudget  = spendable / slotsToFill
 *   size        = min(slotBudget, maxPoolAllocationUsd, tvlCapUsd, maxEntryUsd)
 *
 * When the caps leave `size < minTicketUsd` while more than one slot is open,
 * slotsToFill is reduced and the budget recomputed until the ticket fits (or
 * one slot remains / returns 0). That turns `$110 / 3 slots / $25 / 40% cap`
 * into `3 × ~$36.67`, `$60` into `2 × $30`, and `$90 / 4 slots` into `3 × $30`.
 */
function hasFiniteSlotSizingCore(input: SlotAwareEntrySizeInput): boolean {
  return (
    Number.isFinite(input.walletBalanceUsd) &&
    Number.isFinite(input.remainingSlots) &&
    Number.isFinite(input.minTicketUsd) &&
    Number.isFinite(input.maxEntryUsd)
  );
}

function resolveGasReserveUsd(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function resolveSlotsToFill(spendable: number, remainingSlots: number, minTicket: number): number {
  if (remainingSlots <= 0 || spendable <= 0) return 0;
  if (minTicket <= 0) return remainingSlots;
  return Math.min(remainingSlots, Math.floor(spendable / minTicket));
}

function resolveEqualSlotSize(args: {
  readonly spendable: number;
  readonly slotsToFill: number;
  readonly minTicket: number;
  readonly maxEntry: number;
  readonly maxPoolAllocation: number;
  readonly tvlCap: number;
}): number {
  let slots = args.slotsToFill;
  while (slots >= 1) {
    const slotBudget = args.spendable / slots;
    const size = Math.min(slotBudget, args.maxPoolAllocation, args.tvlCap, args.maxEntry);
    if (!(size > 0)) return 0;
    if (size >= args.minTicket || slots === 1) return size < args.minTicket ? 0 : size;
    slots--;
  }
  return 0;
}

function resolveSlotAwareTvlCap(input: SlotAwareEntrySizeInput): number | undefined {
  if (input.tvlCapUsd != null) return input.tvlCapUsd;
  if (input.poolTvlUsd == null) return undefined;
  return (
    input.poolTvlUsd *
    (validFraction(input.tvlFraction) ? input.tvlFraction : ENTRY_SIZE_TVL_FRACTION)
  );
}

function slotAwareEntryCapUsd(input: SlotAwareEntrySizeInput): number {
  const entryCap =
    Number.isFinite(input.maxEntryUsd) && input.maxEntryUsd >= 0
      ? input.maxEntryUsd
      : Number.POSITIVE_INFINITY;
  const allocationCap = finiteNonNegativeOrInfinity(input.maxPoolAllocationUsd);
  const tvlCap = finiteNonNegativeOrInfinity(resolveSlotAwareTvlCap(input));
  return Math.min(entryCap, allocationCap, tvlCap);
}

function resolveSlotAwareEntrySizeUsd(input: SlotAwareEntrySizeInput): number {
  if (!hasFiniteSlotSizingCore(input)) return 0;
  const spendable = Math.max(0, input.walletBalanceUsd - resolveGasReserveUsd(input.gasReserveUsd));
  const remainingSlots = Math.max(0, Math.floor(input.remainingSlots));
  const minTicket = Math.max(0, input.minTicketUsd);
  const maxEntry = Math.max(0, input.maxEntryUsd);
  const slotsToFill = resolveSlotsToFill(spendable, remainingSlots, minTicket);
  if (slotsToFill <= 0) return 0;
  return resolveEqualSlotSize({
    spendable,
    slotsToFill,
    minTicket,
    maxEntry,
    maxPoolAllocation: finiteNonNegativeOrInfinity(input.maxPoolAllocationUsd),
    tvlCap: finiteNonNegativeOrInfinity(resolveSlotAwareTvlCap(input)),
  });
}

export function computeSlotAwareEntrySizeUsd(input: SlotAwareEntrySizeInput): number {
  const sizeUsd = resolveSlotAwareEntrySizeUsd(input);
  assertValidEntrySizeOutput(sizeUsd, slotAwareEntryCapUsd(input), {
    fn: "computeSlotAwareEntrySizeUsd",
  });
  return sizeUsd;
}

/** Runtime effective min ticket: max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity × MIN_ENTRY_SIZE_PCT). */
export function effectiveEntryMinTicketUsd(input: {
  readonly entrySizeFloorUsd: number | null | undefined;
  readonly minEntrySizeUsd?: number | null | undefined;
  readonly minEntrySizePct?: number | null | undefined;
  readonly equityUsd?: number | null | undefined;
}): number {
  const floor = nonNegativeFinite(input.entrySizeFloorUsd);
  const dynamicMin = dynamicMinEntrySizeUsd({
    equityUsd: input.equityUsd,
    minEntrySizeUsd: input.minEntrySizeUsd,
    minEntrySizePct: input.minEntrySizePct,
  });
  return Math.max(floor, dynamicMin);
}

interface IdleRedeploySizeInput {
  /** Idle capital detected this cycle (USDC + priced SPL + free native SOL live; undeployed paper seed). */
  readonly idleCapitalUsd: number;
  /** Portfolio value = wallet + open positions, as sized by the risk gates. */
  readonly portfolioValueUsd: number;
  /** MAX_PER_POOL_ALLOCATION_PCT — the redeploy size never exceeds this share. */
  readonly maxPerPoolAllocationPct: number;
  /** IDLE_REDEPLOY_MAX_SIZE_USD — the configured hard ceiling on one redeploy. */
  readonly maxSizeUsd: number;
  /** Override for ENTRY_SIZE_WALLET_FRACTION (default 0.5). */
  readonly walletFraction?: number | undefined;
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
  const walletFraction = validFraction(input.walletFraction)
    ? input.walletFraction
    : ENTRY_SIZE_WALLET_FRACTION;
  return Math.max(
    Math.min(
      input.idleCapitalUsd * walletFraction,
      input.portfolioValueUsd * input.maxPerPoolAllocationPct,
      input.maxSizeUsd,
    ),
    0,
  );
}
