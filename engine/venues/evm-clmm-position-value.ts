/**
 * Pure Uniswap V3 / PancakeSwap V3 position valuation for the EVM
 * micro-canary lane.
 *
 * The lane marks its single position from chain state only: `sqrtPriceX96`
 * (pool slot0), the position's liquidity and its tick range. Token amounts use
 * the same exact BigInt tick math the executor mints with, so a mark can never
 * disagree with the position the plan would create.
 *
 * Honesty rules: an invalid tick range, an impossible sqrt price, an
 * out-of-range decimals value or a non-finite computed price returns `null`
 * rather than a fabricated USD number. A zero-liquidity position is a real
 * zero (it holds nothing), not an unknown. Settlement is the lane's
 * stablecoin quote and prices at $1; the base leg is priced in settlement from
 * the pool price.
 */
import { evmAmount0Delta, evmAmount1Delta, evmSqrtRatioAtTick } from "./evm-clmm-math.js";

const MAX_UINT160 = (1n << 160n) - 1n;
const MIN_TICK = -887_272;
const MAX_TICK = 887_272;
const MAX_DECIMALS = 36;
const MAX_PRICE_EXPONENT = 300;

type EvmClmmRangeSide = "below" | "inside" | "above";

export interface EvmClmmPositionValueInput {
  /** Pool `slot0.sqrtPriceX96` (token1_raw per token0_raw, Q96 fixed point). */
  readonly sqrtPriceX96: bigint;
  readonly liquidity: bigint;
  readonly tickLower: number;
  readonly tickUpper: number;
  /** Decimals of the settlement (quote) stablecoin. */
  readonly settlementDecimals: number;
  /** Decimals of the base token (the non-settlement leg). */
  readonly baseDecimals: number;
  /** True when the settlement quote is pool token0 (base is token1). */
  readonly quoteIsToken0: boolean;
}

export interface EvmClmmPositionValue {
  readonly amount0: bigint;
  readonly amount1: bigint;
  readonly settlementAtomic: bigint;
  readonly baseAtomic: bigint;
  readonly settlementAmount: number;
  readonly baseAmount: number;
  /** Base price in settlement units; null when the pool price is unusable. */
  readonly basePriceSettlement: number | null;
  readonly settlementUsd: number | null;
  readonly baseUsd: number | null;
  /** settlementUsd + baseUsd; null unless both legs are measurable. */
  readonly totalUsd: number | null;
  readonly rangeSide: EvmClmmRangeSide;
  readonly inRange: boolean;
}

function isValidDecimals(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_DECIMALS;
}

function isValidTick(value: number): boolean {
  return Number.isSafeInteger(value) && value >= MIN_TICK && value <= MAX_TICK;
}

function finitePositive(value: number): number | null {
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** USD value of a raw token amount at `priceUsd` per whole token. */
export function evmAmountUsd(
  amountAtomic: bigint,
  decimals: number,
  priceUsd: number,
): number | null {
  if (amountAtomic < 0n || !isValidDecimals(decimals)) return null;
  const price = finitePositive(priceUsd);
  if (price === null) return null;
  const amount = Number(amountAtomic) / 10 ** decimals;
  if (!Number.isFinite(amount)) return null;
  const usd = amount * price;
  return Number.isFinite(usd) ? usd : null;
}

/**
 * Human price of token0 in token1 units: `(sqrtPriceX96 / 2^96)^2` scaled by
 * the decimals difference. Null when the result is not finite/positive.
 */
function token1PerToken0(
  sqrtPriceX96: bigint,
  decimals0: number,
  decimals1: number,
): number | null {
  const sqrt = Number(sqrtPriceX96) / 2 ** 96;
  const raw = sqrt * sqrt;
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const exponent = decimals0 - decimals1;
  if (Math.abs(exponent) > MAX_PRICE_EXPONENT) return null;
  const price = raw * 10 ** exponent;
  return Number.isFinite(price) && price > 0 ? price : null;
}

interface RangeAmounts {
  readonly amount0: bigint;
  readonly amount1: bigint;
  readonly rangeSide: EvmClmmRangeSide;
}

function positionAmounts(
  sqrtPriceX96: bigint,
  liquidity: bigint,
  sqrtLower: bigint,
  sqrtUpper: bigint,
): RangeAmounts {
  if (liquidity <= 0n)
    return { amount0: 0n, amount1: 0n, rangeSide: rangeSideOf(sqrtPriceX96, sqrtLower, sqrtUpper) };
  if (sqrtPriceX96 < sqrtLower) {
    return {
      amount0: evmAmount0Delta(sqrtLower, sqrtUpper, liquidity, false),
      amount1: 0n,
      rangeSide: "below",
    };
  }
  if (sqrtPriceX96 >= sqrtUpper) {
    return {
      amount0: 0n,
      amount1: evmAmount1Delta(sqrtLower, sqrtUpper, liquidity, false),
      rangeSide: "above",
    };
  }
  return {
    amount0: evmAmount0Delta(sqrtPriceX96, sqrtUpper, liquidity, false),
    amount1: evmAmount1Delta(sqrtLower, sqrtPriceX96, liquidity, false),
    rangeSide: "inside",
  };
}

function rangeSideOf(sqrtPriceX96: bigint, sqrtLower: bigint, sqrtUpper: bigint): EvmClmmRangeSide {
  if (sqrtPriceX96 < sqrtLower) return "below";
  if (sqrtPriceX96 >= sqrtUpper) return "above";
  return "inside";
}

export interface EvmPoolPriceInput {
  readonly sqrtPriceX96: bigint;
  readonly settlementDecimals: number;
  readonly baseDecimals: number;
  readonly quoteIsToken0: boolean;
}

/**
 * Base-token price in settlement units from the pool's Q96 sqrt price. Null
 * when the price is not finite/positive or a decimals value is out of range.
 */
export function evmBasePriceSettlement(input: EvmPoolPriceInput): number | null {
  if (input.sqrtPriceX96 <= 0n || input.sqrtPriceX96 > MAX_UINT160) return null;
  if (!isValidDecimals(input.settlementDecimals) || !isValidDecimals(input.baseDecimals)) {
    return null;
  }
  const decimals0 = input.quoteIsToken0 ? input.settlementDecimals : input.baseDecimals;
  const decimals1 = input.quoteIsToken0 ? input.baseDecimals : input.settlementDecimals;
  const token1PerToken0Price = token1PerToken0(input.sqrtPriceX96, decimals0, decimals1);
  if (token1PerToken0Price === null) return null;
  return input.quoteIsToken0
    ? finitePositive(1 / token1PerToken0Price)
    : finitePositive(token1PerToken0Price);
}

/**
 * Mark a CLMM position from chain state. Returns null for invalid inputs;
 * otherwise every amount is exact and USD fields are null only when a price
 * leg is genuinely unmeasurable.
 */
// oxlint-disable-next-line complexity -- exact CLMM mark: input validation, three range sides and two price legs.
export function evmClmmPositionValue(
  input: EvmClmmPositionValueInput,
): EvmClmmPositionValue | null {
  if (input.sqrtPriceX96 <= 0n || input.sqrtPriceX96 > MAX_UINT160) return null;
  if (input.liquidity < 0n) return null;
  if (!isValidTick(input.tickLower) || !isValidTick(input.tickUpper)) return null;
  if (input.tickLower >= input.tickUpper) return null;
  if (!isValidDecimals(input.settlementDecimals) || !isValidDecimals(input.baseDecimals)) {
    return null;
  }
  const sqrtLower = evmSqrtRatioAtTick(input.tickLower);
  const sqrtUpper = evmSqrtRatioAtTick(input.tickUpper);
  if (sqrtLower === null || sqrtUpper === null || sqrtUpper <= sqrtLower) return null;

  const amounts = positionAmounts(input.sqrtPriceX96, input.liquidity, sqrtLower, sqrtUpper);
  const settlementAtomic = input.quoteIsToken0 ? amounts.amount0 : amounts.amount1;
  const baseAtomic = input.quoteIsToken0 ? amounts.amount1 : amounts.amount0;
  const settlementAmount = Number(settlementAtomic) / 10 ** input.settlementDecimals;
  const baseAmount = Number(baseAtomic) / 10 ** input.baseDecimals;
  if (!Number.isFinite(settlementAmount) || !Number.isFinite(baseAmount)) return null;

  const basePriceSettlement = evmBasePriceSettlement(input);

  const settlementUsd = evmAmountUsd(settlementAtomic, input.settlementDecimals, 1);
  const baseUsd =
    baseAtomic === 0n
      ? 0
      : basePriceSettlement === null
        ? null
        : evmAmountUsd(baseAtomic, input.baseDecimals, basePriceSettlement);
  const totalUsd =
    input.liquidity === 0n
      ? 0
      : settlementUsd === null || baseUsd === null
        ? null
        : settlementUsd + baseUsd;

  return {
    amount0: amounts.amount0,
    amount1: amounts.amount1,
    settlementAtomic,
    baseAtomic,
    settlementAmount,
    baseAmount,
    basePriceSettlement,
    settlementUsd,
    baseUsd,
    totalUsd,
    rangeSide: amounts.rangeSide,
    inRange: amounts.rangeSide === "inside",
  };
}
