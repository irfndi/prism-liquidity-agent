/**
 * Pure venue math helpers (milestones M1/M3 of
 * docs/plan/2026-12-15-multi-venue-expansion.md).
 *
 * Everything here is read-only, fail-closed math: invalid, missing, negative,
 * non-finite, or out-of-range inputs resolve to `null` (or `false` for
 * capability/range predicates) instead of fabricating a value. None of this is
 * execution math — live transactions must use the venue's official SDK.
 *
 * Capability and range checks dispatch on `engine/venue.ts`; nothing in this
 * module assumes a pool is Meteora DLMM.
 */
import type { VenueCapabilities, VenueId } from "./venue.js";
import { venueById } from "./venue.js";
import type { VenueRange } from "./venue-model.js";

export interface ConstantProductLpShareInput {
  readonly lpAmountAtomic: bigint;
  readonly lpSupplyAtomic: bigint;
}

export interface ConstantProductLpPositionInput extends ConstantProductLpShareInput {
  readonly reserveXAtomic: bigint;
  readonly reserveYAtomic: bigint;
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly priceXUsd: number | null | undefined;
  readonly priceYUsd: number | null | undefined;
}

export interface ConstantProductLpValuation {
  readonly share: number;
  readonly valueUsd: number;
}

export interface TickRangeInput {
  readonly lowerTick: number;
  readonly upperTick: number;
  readonly tickSpacing: number;
  readonly minTick?: number | undefined;
  readonly maxTick?: number | undefined;
}

export type TickRangeValidation =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

export interface AlignedTickRange {
  readonly lowerTick: number;
  readonly upperTick: number;
}

/** 1.0001^tick is finite and positive over this range with ample headroom. */
const MIN_SAFE_TICK = -1_000_000;
const MAX_SAFE_TICK = 1_000_000;
const TICK_BASE = 1.0001;
const LN_TICK_BASE = Math.log(TICK_BASE);

const Q64_MASK = (1n << 64n) - 1n;
const Q64_SCALE_NUMBER = 2 ** 64;

function isValidDecimals(decimals: number): boolean {
  return Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 18;
}

function isFinitePositive(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

function atomicToUnits(amountAtomic: bigint, decimals: number): number | null {
  if (amountAtomic < 0n) return null;
  const raw = Number(amountAtomic);
  if (!Number.isFinite(raw)) return null;
  const units = raw / 10 ** decimals;
  return Number.isFinite(units) ? units : null;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function capabilitiesForVenue(venue: VenueId): VenueCapabilities | null {
  // Unknown ids can reach this at runtime despite the VenueId type; fail closed.
  const capabilities: VenueCapabilities | undefined = venueById(venue);
  return capabilities ?? null;
}

function bigintBitLength(value: bigint): number {
  return value.toString(2).length;
}

/**
 * Convert a positive bigint ratio (< 1) to a JS number with ~53 bits of
 * precision. Scales the numerator adaptively to a ~64-bit quotient so very
 * small or very large ratios keep their significant bits, then applies the
 * scale in chunks that never overflow/underflow an intermediate double.
 */
function bigintRatioToNumber(numerator: bigint, denominator: bigint): number {
  const bitsNumerator = bigintBitLength(numerator);
  const bitsDenominator = bigintBitLength(denominator);
  const shift = Math.max(0, 64 + bitsDenominator - bitsNumerator);
  const scaled = (numerator << BigInt(shift)) / denominator;
  let result = Number(scaled);
  let remaining = shift;
  while (remaining > 500) {
    result *= 2 ** -500;
    remaining -= 500;
    if (result === 0) return 0;
  }
  if (remaining > 0) result *= 2 ** -remaining;
  return result;
}

/**
 * Fraction of a constant-product pool owned by an LP amount, in [0, 1].
 * `lpAmountAtomic >= lpSupplyAtomic` clamps to 1. Zero/negative amounts or
 * supply return `null`; an unrepresentable (non-finite) share returns `null`.
 */
export function constantProductLpShare(input: ConstantProductLpShareInput): number | null {
  const { lpAmountAtomic, lpSupplyAtomic } = input;
  if (lpAmountAtomic <= 0n || lpSupplyAtomic <= 0n) return null;
  if (lpAmountAtomic >= lpSupplyAtomic) return 1;
  const lpNumber = Number(lpAmountAtomic);
  const supplyNumber = Number(lpSupplyAtomic);
  let share: number;
  if (Number.isFinite(lpNumber) && Number.isFinite(supplyNumber)) {
    share = lpNumber / supplyNumber;
  } else {
    share = bigintRatioToNumber(lpAmountAtomic, lpSupplyAtomic);
  }
  if (!Number.isFinite(share) || share < 0 || share > 1) return null;
  return share;
}

/**
 * USD value of a constant-product LP position:
 * share × (reserveX in units × priceX + reserveY in units × priceY).
 *
 * Swap fees accrue inside the pool reserves, so this mark **includes accrued
 * fees** (embedded-in-lp accounting). Callers must not also credit fee claims
 * or paper fee accrual on top of this value — that double counts PnL.
 *
 * Requires valid integer decimals in 0..18, non-negative reserves, positive LP
 * amount and supply, and finite positive USD prices for both legs. No fallback
 * prices are ever fabricated. Returns `null` when the result is not finite or
 * not strictly positive.
 */
interface ValidValuationInputs {
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly priceXUsd: number;
  readonly priceYUsd: number;
}

function validateValuationInputs(
  input: ConstantProductLpPositionInput,
): ValidValuationInputs | null {
  if (!isValidDecimals(input.decimalsX) || !isValidDecimals(input.decimalsY)) return null;
  if (input.reserveXAtomic < 0n || input.reserveYAtomic < 0n) return null;
  if (!isFinitePositive(input.priceXUsd) || !isFinitePositive(input.priceYUsd)) return null;
  return {
    decimalsX: input.decimalsX,
    decimalsY: input.decimalsY,
    priceXUsd: input.priceXUsd,
    priceYUsd: input.priceYUsd,
  };
}

function constantProductReserveValueUsd(
  input: ConstantProductLpPositionInput,
  valid: ValidValuationInputs,
  share: number,
): number | null {
  const unitsX = atomicToUnits(input.reserveXAtomic, valid.decimalsX);
  const unitsY = atomicToUnits(input.reserveYAtomic, valid.decimalsY);
  if (unitsX === null || unitsY === null) return null;
  const valueUsd = share * (unitsX * valid.priceXUsd + unitsY * valid.priceYUsd);
  return Number.isFinite(valueUsd) && valueUsd > 0 ? valueUsd : null;
}

export function valueConstantProductLpPosition(
  input: ConstantProductLpPositionInput,
): ConstantProductLpValuation | null {
  const valid = validateValuationInputs(input);
  if (valid === null) return null;
  const share = constantProductLpShare({
    lpAmountAtomic: input.lpAmountAtomic,
    lpSupplyAtomic: input.lpSupplyAtomic,
  });
  if (share === null) return null;
  const valueUsd = constantProductReserveValueUsd(input, valid, share);
  if (valueUsd === null) return null;
  return { share, valueUsd };
}

/**
 * Constant-product invariant `reserveX × reserveY` in atomic units. Returns
 * `null` when either reserve is negative.
 */
export function constantProductInvariantK(
  reserveXAtomic: bigint,
  reserveYAtomic: bigint,
): bigint | null {
  if (reserveXAtomic < 0n || reserveYAtomic < 0n) return null;
  return reserveXAtomic * reserveYAtomic;
}

/**
 * Approximate price `1.0001^tick` from an integer tick. Read-only helper;
 * live execution and exact tick math use the venue's official SDK. Returns
 * `null` for non-integers, non-finite values, ticks outside
 * [-1_000_000, 1_000_000], or a non-finite/non-positive result.
 */
export function priceFromTick(tick: number): number | null {
  if (!Number.isSafeInteger(tick)) return null;
  if (tick < MIN_SAFE_TICK || tick > MAX_SAFE_TICK) return null;
  const price = TICK_BASE ** tick;
  if (!Number.isFinite(price) || price <= 0) return null;
  return price;
}

/**
 * Approximate tick `floor(ln(price) / ln(1.0001))` from a positive finite
 * price. Read-only helper (floating-point rounding can land one tick below on
 * exact boundaries). Returns `null` for non-finite/non-positive prices or a
 * result outside [-1_000_000, 1_000_000].
 */
export function tickFromPrice(price: number): number | null {
  if (!Number.isFinite(price) || price <= 0) return null;
  const tick = Math.floor(Math.log(price) / LN_TICK_BASE);
  if (!Number.isSafeInteger(tick)) return null;
  if (tick < MIN_SAFE_TICK || tick > MAX_SAFE_TICK) return null;
  return normalizeZero(tick);
}

/**
 * Venue convention: a tick is in range when `lowerTick <= tick < upperTick`
 * (lower inclusive, upper exclusive). Non-integers and non-finite values are
 * always out of range; an empty/inverted range is out of range.
 */
export function isTickInRange(tick: number, lowerTick: number, upperTick: number): boolean {
  if (
    !Number.isSafeInteger(tick) ||
    !Number.isSafeInteger(lowerTick) ||
    !Number.isSafeInteger(upperTick)
  ) {
    return false;
  }
  return lowerTick <= tick && tick < upperTick;
}

/**
 * Validate a tick range against integer/tick-spacing rules and optional
 * inclusive bounds. Venue-specific min/max ticks are never hardcoded — pass
 * `minTick`/`maxTick` when the venue defines them.
 */
function validateTickIntegerInputs(input: TickRangeInput): string | null {
  if (!Number.isSafeInteger(input.tickSpacing) || input.tickSpacing <= 0) {
    return "tickSpacing must be a positive integer";
  }
  if (!Number.isSafeInteger(input.lowerTick)) return "lowerTick must be an integer";
  if (!Number.isSafeInteger(input.upperTick)) return "upperTick must be an integer";
  return null;
}

function validateTickBoundsInputs(
  minTick: number | undefined,
  maxTick: number | undefined,
): string | null {
  if (minTick !== undefined && !Number.isSafeInteger(minTick)) {
    return "minTick must be an integer";
  }
  if (maxTick !== undefined && !Number.isSafeInteger(maxTick)) {
    return "maxTick must be an integer";
  }
  if (minTick !== undefined && maxTick !== undefined && minTick > maxTick) {
    return "minTick must not exceed maxTick";
  }
  return null;
}

function validateTickOrderAndSpacing(
  lowerTick: number,
  upperTick: number,
  tickSpacing: number,
): string | null {
  if (lowerTick >= upperTick) return "lowerTick must be less than upperTick";
  if (lowerTick % tickSpacing !== 0) return "lowerTick must be a multiple of tickSpacing";
  if (upperTick % tickSpacing !== 0) return "upperTick must be a multiple of tickSpacing";
  return null;
}

function validateTickRangeBounds(input: TickRangeInput): string | null {
  if (input.minTick !== undefined && input.lowerTick < input.minTick) {
    return "lowerTick is below minTick";
  }
  if (input.maxTick !== undefined && input.upperTick > input.maxTick) {
    return "upperTick is above maxTick";
  }
  return null;
}

export function validateTickRange(input: TickRangeInput): TickRangeValidation {
  const error =
    validateTickIntegerInputs(input) ??
    validateTickBoundsInputs(input.minTick, input.maxTick) ??
    validateTickOrderAndSpacing(input.lowerTick, input.upperTick, input.tickSpacing) ??
    validateTickRangeBounds(input);
  return error === null ? { valid: true } : { valid: false, reason: error };
}

/**
 * Round an integer tick to the nearest multiple of `tickSpacing`. Returns
 * `null` for non-integer/non-finite inputs, non-positive/non-integer spacing,
 * or a result outside the safe-integer range.
 */
export function roundTickToSpacing(tick: number, tickSpacing: number): number | null {
  if (!Number.isSafeInteger(tick)) return null;
  if (!Number.isSafeInteger(tickSpacing) || tickSpacing <= 0) return null;
  const tickBig = BigInt(tick);
  const spacingBig = BigInt(tickSpacing);
  const remainder = ((tickBig % spacingBig) + spacingBig) % spacingBig;
  const floorMultiple = (tickBig - remainder) / spacingBig;
  const roundedMultiple = floorMultiple + (remainder * 2n >= spacingBig ? 1n : 0n);
  const result = Number(roundedMultiple * spacingBig);
  if (!Number.isSafeInteger(result)) return null;
  return normalizeZero(result);
}

/**
 * Expand a tick range outward onto tick-spacing multiples: lower rounded down
 * (floor multiple), upper rounded up (ceil multiple), widened to at least one
 * spacing when both land on the same multiple. Lower must not exceed upper;
 * optional bounds are checked inclusively against the aligned result. Returns
 * `null` on any invalid input or bound violation.
 */
function alignUpperTick(
  alignedLower: number,
  upperTick: number,
  tickSpacing: number,
): number | null {
  const alignedUpper = Math.ceil(upperTick / tickSpacing) * tickSpacing;
  if (!Number.isSafeInteger(alignedUpper)) return null;
  if (alignedUpper > alignedLower) return alignedUpper;
  const widened = alignedLower + tickSpacing;
  return Number.isSafeInteger(widened) ? widened : null;
}

function alignedRangeWithinBounds(
  alignedLower: number,
  alignedUpper: number,
  minTick: number | undefined,
  maxTick: number | undefined,
): boolean {
  if (minTick !== undefined && alignedLower < minTick) return false;
  if (maxTick !== undefined && alignedUpper > maxTick) return false;
  return true;
}

function validateAlignInputs(input: TickRangeInput): boolean {
  if (!Number.isSafeInteger(input.tickSpacing) || input.tickSpacing <= 0) return false;
  if (!Number.isSafeInteger(input.lowerTick) || !Number.isSafeInteger(input.upperTick)) {
    return false;
  }
  if (input.lowerTick > input.upperTick) return false;
  return validateTickBoundsInputs(input.minTick, input.maxTick) === null;
}

export function alignTickRange(input: TickRangeInput): AlignedTickRange | null {
  if (!validateAlignInputs(input)) return null;
  const alignedLower = Math.floor(input.lowerTick / input.tickSpacing) * input.tickSpacing;
  if (!Number.isSafeInteger(alignedLower)) return null;
  const alignedUpper = alignUpperTick(alignedLower, input.upperTick, input.tickSpacing);
  if (alignedUpper === null) return null;
  if (!alignedRangeWithinBounds(alignedLower, alignedUpper, input.minTick, input.maxTick)) {
    return null;
  }
  return {
    lowerTick: normalizeZero(alignedLower),
    upperTick: normalizeZero(alignedUpper),
  };
}

/**
 * Approximate conversion of a Q64.64 square-root price to a JS number:
 * `sqrtPriceX64 / 2^64` (square the result for the token1/token0 price before
 * decimal adjustment). Read-only and lossy beyond double precision — never
 * use it to derive execution bounds or exact tick math. Negative bigints and
 * values whose conversion overflows to non-finite return `null`.
 */
export function sqrtPriceX64ToNumber(sqrtPriceX64: bigint): number | null {
  if (sqrtPriceX64 < 0n) return null;
  const whole = sqrtPriceX64 >> 64n;
  const fraction = sqrtPriceX64 & Q64_MASK;
  const wholeNumber = Number(whole);
  if (!Number.isFinite(wholeNumber)) return null;
  const result = wholeNumber + Number(fraction) / Q64_SCALE_NUMBER;
  if (!Number.isFinite(result)) return null;
  return result;
}

/**
 * True when a venue range shape matches the venue's pricing model: `bins`
 * only for bin venues, `ticks` only for concentrated-tick venues, and `none`
 * only for constant-product venues. Unknown venues or range kinds fail closed.
 */
export function rangeMatchesVenue(venue: VenueId, range: VenueRange): boolean {
  const capabilities = capabilitiesForVenue(venue);
  if (capabilities === null) return false;
  switch (range.kind) {
    case "bins":
      return capabilities.pricingModel === "bins";
    case "ticks":
      return capabilities.pricingModel === "concentrated-ticks";
    case "none":
      return capabilities.pricingModel === "constant-product";
    default:
      return false;
  }
}

/**
 * True only for a venue that is both ranged and supports atomic rebalance.
 * Unknown venues fail closed.
 */
export function rebalanceAllowedForVenue(venue: VenueId): boolean {
  const capabilities = capabilitiesForVenue(venue);
  if (capabilities === null) return false;
  return capabilities.ranged && capabilities.atomicRebalance;
}
