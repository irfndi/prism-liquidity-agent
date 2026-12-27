/**
 * Pure entry-size math, extracted verbatim from the ENTER slot in
 * engine/program.ts so both the normal entry path and the opt-in
 * idle-capital redeploy pass share one source of truth.
 */
import {
  compareUsdMicroTimes,
  microUsdToUsd,
  usdMicroLessThan,
  usdToMicroUsd,
  usdToMicroUsdScaled,
} from "./fixed-usd.js";
import { assertValidEntrySizeOutput } from "./invariants.js";
import {
  computeFractionalKellyScale,
  computeRiskBudgetSizeUsd,
  type FractionalKellyInput,
  type RiskBudgetInput,
} from "./lp-position-sizing.js";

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
 * Fraction of measured active-band USD depth one entry may take
 * (`ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION`): caps self-dilution and exit
 * slippage when the active/range bins are thin even though total pool TVL is
 * deep. 0 = off; applied only when measured active-band depth is provided
 * (`activeBandDepthUsd > 0`) so unmeasured callers stay backward-compatible.
 */
const ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION = 0.15;

/**
 * Resolve the active-band depth fraction: absent/undefined uses the default
 * (0.15); an explicit non-positive or non-finite value disables the cap (0).
 */
export function resolveEntrySizeActiveBinDepthFraction(value: number | null | undefined): number {
  if (value === undefined || value === null) return ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION;
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

/**
 * USD ticket cap from measured active-band depth:
 * `activeBandDepthUsd × fraction`. Null (no cap) unless BOTH the measured
 * depth and the configured fraction are positive finite — unmeasured depth
 * never fabricates a cap, and fraction 0 disables the knob. Lean twin:
 * `active_depth_cap_cents` in Kernels.lean (cents + bps quantization).
 */
export function activeBandDepthCapUsd(
  activeBandDepthUsd: number | null | undefined,
  entrySizeActiveBinDepthFraction?: number | null,
): number | null {
  if (
    activeBandDepthUsd === undefined ||
    activeBandDepthUsd === null ||
    !Number.isFinite(activeBandDepthUsd) ||
    activeBandDepthUsd <= 0
  ) {
    return null;
  }
  const fraction = resolveEntrySizeActiveBinDepthFraction(entrySizeActiveBinDepthFraction);
  if (!(fraction > 0)) return null;
  const cap = activeBandDepthUsd * fraction;
  return Number.isFinite(cap) && cap > 0 ? cap : null;
}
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
 * and binds only once a 5%-of-equity ceiling exceeds it, i.e. above a $200k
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
  const sizeMicro = usdToMicroUsd(sizeUsd);
  const minMicro = usdToMicroUsd(minTicketUsd);
  if (sizeMicro === null || minMicro === null) return sizeUsd < minTicketUsd;
  return usdMicroLessThan(sizeMicro, minMicro);
}

/** Inputs of the effective min-ticket floor: `max(ENTRY_SIZE_FLOOR_USD,
 *  MIN_ENTRY_SIZE_USD, extraFloorUsd, equity × MIN_ENTRY_SIZE_PCT)`. */
export interface MinTicketFloorInput {
  readonly entrySizeFloorUsd?: number | null | undefined;
  readonly minEntrySizeUsd?: number | null | undefined;
  readonly minEntrySizePct?: number | null | undefined;
  readonly equityUsd?: number | null | undefined;
  /** Additional fixed floor (e.g. a derived capital-policy minimum ticket). */
  readonly extraFloorUsd?: number | null | undefined;
}

/**
 * Integer-exact min-ticket skip (money-float audit F10): a positive finite
 * finalized size strictly below the effective floor. The fixed floors are
 * quantized to micro-USD and the `equity × MIN_ENTRY_SIZE_PCT` term is
 * cross-multiplied in exact decimal (`equityMicro × pct ? sizeMicro`), so no
 * float quotient or product rounding sits before the compare. Non-finite /
 * non-positive sizing preserves the legacy fail-closed semantics of
 * `isBelowMinTicket` (no trip).
 */
export function belowEffectiveMinTicket(
  sizeUsd: number | undefined,
  input: MinTicketFloorInput,
): boolean {
  if (sizeUsd === undefined || !Number.isFinite(sizeUsd) || sizeUsd <= 0) return false;
  const sizeMicro = usdToMicroUsd(sizeUsd);
  if (sizeMicro === null || sizeMicro <= 0n) return false;
  if (belowFixedMinFloor(sizeMicro, input)) return true;
  return belowPctFloor(sizeMicro, input);
}

/** Strict micro-USD `size < max(floor, staticMin, extraFloor)`. */
function belowFixedMinFloor(sizeMicro: bigint, input: MinTicketFloorInput): boolean {
  const fixedFloors = [input.entrySizeFloorUsd, input.minEntrySizeUsd, input.extraFloorUsd];
  for (const fixedUsd of fixedFloors) {
    const floorMicro = usdToMicroUsd(nonNegativeFinite(fixedUsd));
    if (floorMicro !== null && floorMicro > 0n && usdMicroLessThan(sizeMicro, floorMicro)) {
      return true;
    }
  }
  return false;
}

/** Exact cross-multiplied `size < equity × pct` (off when pct/equity is 0). */
function belowPctFloor(sizeMicro: bigint, input: MinTicketFloorInput): boolean {
  const pct = nonNegativeFinite(input.minEntrySizePct);
  const equity = nonNegativeFinite(input.equityUsd);
  if (pct <= 0 || equity <= 0) return false;
  const equityMicro = usdToMicroUsd(equity);
  return equityMicro !== null && compareUsdMicroTimes(equityMicro, pct, sizeMicro) === 1;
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

/** Micro-USD of `equity × pct` when the percentage term is active (both
 *  positive finite); null when the term is disabled (0 ≤ 1e-6 USD). */
function pctTermMicroUsd(equityUsd: number, pct: number): bigint | null {
  if (!(pct > 0) || !(equityUsd > 0)) return null;
  return usdToMicroUsdScaled(equityUsd, pct);
}

/**
 * Effective min-ticket floor: max(static MIN_ENTRY_SIZE_USD, equity ×
 * MIN_ENTRY_SIZE_PCT). The percentage term keeps the floor proportional to
 * fund growth; 0/absent pct preserves the static behavior exactly. Integer
 * micro-USD (F10): the percentage product is quantized once.
 */
export function dynamicMinEntrySizeUsd(input: {
  readonly equityUsd: number | null | undefined;
  readonly minEntrySizeUsd?: number | null | undefined;
  readonly minEntrySizePct?: number | null | undefined;
}): number {
  const staticMin = nonNegativeFinite(input.minEntrySizeUsd);
  const pct = nonNegativeFinite(input.minEntrySizePct);
  const equity = nonNegativeFinite(input.equityUsd);
  const dynamicMinMicro = pctTermMicroUsd(equity, pct);
  if (dynamicMinMicro === null) return staticMin;
  return Math.max(staticMin, microUsdToUsd(dynamicMinMicro));
}

/**
 * Effective max-ticket ceiling: min(static MAX_ENTRY_SIZE_USD, equity ×
 * MAX_ENTRY_SIZE_PCT). The static value remains an absolute safety ceiling;
 * 0/absent pct preserves the static behavior exactly. Integer micro-USD (F10).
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
  const dynamicMaxMicro = pctTermMicroUsd(equity, pct);
  if (dynamicMaxMicro === null) return staticMax;
  return Math.min(staticMax, microUsdToUsd(dynamicMaxMicro));
}

/**
 * Effective ceiling for a lane-specific dollar cap (launch position, idle
 * redeploy, mint-authority runner): min(static cap, equity x pct). The static
 * cap stays the lane's deliberate smaller-bet choice; the percentage form lets
 * it track equity instead of freezing at a dollar amount, and 0/absent pct
 * preserves the static behaviour exactly. Integer micro-USD (F10).
 */
export function dynamicLaneMaxUsd(input: {
  readonly equityUsd: number | null | undefined;
  readonly staticUsd: number | null | undefined;
  readonly pct?: number | null | undefined;
}): number {
  const staticUsd = nonNegativeFinite(input.staticUsd);
  const pct = nonNegativeFinite(input.pct);
  const equity = nonNegativeFinite(input.equityUsd);
  const scaledMicro = pctTermMicroUsd(equity, pct);
  if (scaledMicro === null) return staticUsd;
  return Math.min(staticUsd, microUsdToUsd(scaledMicro));
}

function validFraction(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

/**
 * Opt-in LP Upgrade 3 ceilings: a risk-budget cap (max equity loss at the
 * stop) followed by fractional-Kelly scaling from the closed ledger. Both are
 * strict MIN-style caps — they can only shrink a ticket — and both are absent
 * by default, so a caller that omits them gets byte-identical sizing.
 */
function applyLpSizingCaps(args: {
  readonly sizeUsd: number;
  readonly riskBudget?: RiskBudgetInput | null | undefined;
  readonly fractionalKelly?: FractionalKellyInput | null | undefined;
}): number {
  let sizeUsd = args.sizeUsd;
  if (args.riskBudget != null) {
    const budget = computeRiskBudgetSizeUsd(args.riskBudget);
    if (budget !== null) sizeUsd = Math.min(sizeUsd, budget.maxSizeUsd);
  }
  if (args.fractionalKelly != null) {
    const kelly = computeFractionalKellyScale(args.fractionalKelly);
    if (kelly.sizeMultiplier < 1) sizeUsd *= kelly.sizeMultiplier;
  }
  return Math.max(0, sizeUsd);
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
  /** Measured USD depth in the active/range band; absent/0 = uncapped. */
  readonly activeBandDepthUsd?: number | null | undefined;
  /** Override for ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION (default 0.15; 0 = off). */
  readonly entrySizeActiveBinDepthFraction?: number | undefined;
  /** Opt-in risk-budget ceiling (`RISK_BUDGET_MAX_TRADE_RISK_PCT`). */
  readonly riskBudget?: RiskBudgetInput | null | undefined;
  /** Opt-in fractional-Kelly scaling (`KELLY_SIZING_ENABLED`). */
  readonly fractionalKelly?: FractionalKellyInput | null | undefined;
}

/**
 * Conservative base entry size: the tightest of walletFraction × wallet
 * balance, tvlFraction × pool TVL, and the ceiling (ENTRY_SIZE_CAP_USD by
 * default, or the caller's `maxSizeUsd`), floored at the dust floor — except
 * the floor is itself capped by the wallet/TVL shares, so a wallet that cannot
 * fund the floor sizes at what it CAN fund (often 0) and lets the downstream
 * dust gates reject, instead of fabricating an unfundable $10.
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
  const depthCapUsd = activeBandDepthCapUsd(
    input.activeBandDepthUsd,
    input.entrySizeActiveBinDepthFraction,
  );
  const maxPositionSize = Math.min(
    walletHalfUsd,
    tvlShareUsd,
    maxSizeUsd,
    depthCapUsd ?? Number.POSITIVE_INFINITY,
  );
  // The floor must never fabricate size the caps cannot fund: the old
  // unconditional $10 floor sized a $10 entry on an $8 wallet (125% of
  // wallet), which then churned risk-gate dust rejections forever. The
  // floor is itself capped by the wallet/TVL shares; what remains below
  // the dust floor is rejected downstream instead of being invented here.
  // It is also bounded by `maxPositionSize`: an inverted floor > maxSizeUsd
  // (a misconfigured micro profile) must never return above the hard cap —
  // the result stays capped and lets `[min-ticket]` skip it fail-closed.
  const floorUsd = Math.min(input.floorUsd ?? ENTRY_SIZE_FLOOR_USD, maxPositionSize);
  const sizeUsd = applyLpSizingCaps({
    sizeUsd: Math.max(maxPositionSize, floorUsd, 0),
    riskBudget: input.riskBudget,
    fractionalKelly: input.fractionalKelly,
  });
  assertValidEntrySizeOutput(sizeUsd, maxSizeUsd, { fn: "computeEntrySizeUsd" });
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
  /** Measured USD depth in the active/range band; absent/0 = uncapped. */
  readonly activeBandDepthUsd?: number | null | undefined;
  /** Override for ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION (default 0.15; 0 = off). */
  readonly entrySizeActiveBinDepthFraction?: number | undefined;
  /** Opt-in risk-budget ceiling (`RISK_BUDGET_MAX_TRADE_RISK_PCT`). */
  readonly riskBudget?: RiskBudgetInput | null | undefined;
  /** Opt-in fractional-Kelly scaling (`KELLY_SIZING_ENABLED`). */
  readonly fractionalKelly?: FractionalKellyInput | null | undefined;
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

function resolveSlotAwareActiveDepthCap(input: SlotAwareEntrySizeInput): number | undefined {
  const cap = activeBandDepthCapUsd(
    input.activeBandDepthUsd,
    input.entrySizeActiveBinDepthFraction,
  );
  return cap === null ? undefined : cap;
}

function resolveSlotAwareEntryCap(input: SlotAwareEntrySizeInput): number {
  return Math.min(
    finiteNonNegativeOrInfinity(resolveSlotAwareTvlCap(input)),
    finiteNonNegativeOrInfinity(resolveSlotAwareActiveDepthCap(input)),
  );
}

function slotAwareEntryCapUsd(input: SlotAwareEntrySizeInput): number {
  const entryCap =
    Number.isFinite(input.maxEntryUsd) && input.maxEntryUsd >= 0
      ? input.maxEntryUsd
      : Number.POSITIVE_INFINITY;
  const allocationCap = finiteNonNegativeOrInfinity(input.maxPoolAllocationUsd);
  return Math.min(entryCap, allocationCap, resolveSlotAwareEntryCap(input));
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
    tvlCap: resolveSlotAwareEntryCap(input),
  });
}

export function computeSlotAwareEntrySizeUsd(input: SlotAwareEntrySizeInput): number {
  const sizeUsd = applyLpSizingCaps({
    sizeUsd: resolveSlotAwareEntrySizeUsd(input),
    riskBudget: input.riskBudget,
    fractionalKelly: input.fractionalKelly,
  });
  assertValidEntrySizeOutput(sizeUsd, slotAwareEntryCapUsd(input), {
    fn: "computeSlotAwareEntrySizeUsd",
  });
  return sizeUsd;
}
