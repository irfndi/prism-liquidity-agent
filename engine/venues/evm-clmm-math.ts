/**
 * Exact Uniswap V3 / PancakeSwap V3 tick and liquidity math, in BigInt.
 *
 * The micro-canary mints a SINGLE-SIDED settlement-quote position strictly on
 * one side of the active tick, and both amount minimums must describe exactly
 * what that position consumes so a price move into the band reverts instead of
 * filling a partial two-sided position. Uniswap derives the position's
 * liquidity from `amountDesired` (rounding down) and then rounds the consumed
 * amount UP, so `amountMin === amountDesired` can revert on a one-wei rounding
 * difference for a token0-quote band. The exact minimum is the amount the
 * derived liquidity actually consumes:
 *
 *   liquidity = getLiquidityForAmount{0,1}(amountDesired, sqrtLower, sqrtUpper)
 *   amountMin = getAmount{0,1}Delta(sqrtLower, sqrtUpper, liquidity, roundUp)
 *
 * `getSqrtRatioAtTick` is the canonical TickMath bit-shift algorithm, so the
 * band edges agree with the pool's own `tickSpacing`-aligned ticks instead of
 * a floating-point `1.0001^tick` approximation.
 */

const EVM_MIN_TICK = -887_272;
const EVM_MAX_TICK = 887_272;

const Q96 = 1n << 96n;
const UINT256_MAX = (1n << 256n) - 1n;
const Q32 = 1n << 32n;

/** TickMath's 128-bit multipliers for each set bit of |tick|. */
const TICK_MULTIPLIERS: ReadonlyArray<readonly [bigint, bigint]> = [
  [0x2n, 0xfff97272373d413259a46990580e213an],
  [0x4n, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8n, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10n, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20n, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40n, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80n, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100n, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200n, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400n, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800n, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000n, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000n, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000n, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000n, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000n, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000n, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000n, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000n, 0x48a170391f7dc42444e8fa2n],
];

const ONE_Q128 = 0x100000000000000000000000000000000n;
const TICK_BIT_ONE_MULTIPLIER = 0xfffcb933bd6fad37aa2d162d1a594001n;

/**
 * `sqrt(1.0001^tick) * 2^96` as an unsigned fixed-point integer, or null for a
 * non-integer / out-of-range tick. Matches Uniswap TickMath `getSqrtRatioAtTick`.
 */
export function evmSqrtRatioAtTick(tick: number): bigint | null {
  if (!Number.isSafeInteger(tick) || tick < EVM_MIN_TICK || tick > EVM_MAX_TICK) return null;
  const absTick = BigInt(Math.abs(tick));
  let ratio = (absTick & 0x1n) === 0n ? ONE_Q128 : TICK_BIT_ONE_MULTIPLIER;
  for (const [bit, multiplier] of TICK_MULTIPLIERS) {
    if ((absTick & bit) !== 0n) ratio = (ratio * multiplier) >> 128n;
  }
  if (tick > 0) ratio = UINT256_MAX / ratio;
  // Shift Q128.128 down to Q128.96, rounding up so the tick is recoverable.
  return (ratio >> 32n) + (ratio % Q32 === 0n ? 0n : 1n);
}

function mulDiv(a: bigint, b: bigint, denominator: bigint): bigint {
  return (a * b) / denominator;
}

function mulDivUp(a: bigint, b: bigint, denominator: bigint): bigint {
  const product = a * b;
  const quotient = product / denominator;
  return product % denominator === 0n ? quotient : quotient + 1n;
}

function divUp(a: bigint, denominator: bigint): bigint {
  const quotient = a / denominator;
  return a % denominator === 0n ? quotient : quotient + 1n;
}

/** Liquidity bought by `amount0` across `[sqrtLower, sqrtUpper]` (rounds down). */
export function evmLiquidityForAmount0(
  amount0: bigint,
  sqrtLower: bigint,
  sqrtUpper: bigint,
): bigint {
  if (amount0 <= 0n || sqrtLower <= 0n || sqrtUpper <= sqrtLower) return 0n;
  const intermediate = mulDiv(sqrtLower, sqrtUpper, Q96);
  return mulDiv(amount0, intermediate, sqrtUpper - sqrtLower);
}

/** Liquidity bought by `amount1` across `[sqrtLower, sqrtUpper]` (rounds down). */
export function evmLiquidityForAmount1(
  amount1: bigint,
  sqrtLower: bigint,
  sqrtUpper: bigint,
): bigint {
  if (amount1 <= 0n || sqrtUpper <= sqrtLower) return 0n;
  return mulDiv(amount1, Q96, sqrtUpper - sqrtLower);
}

/** Token0 consumed by `liquidity` across the range (round up when asked). */
export function evmAmount0Delta(
  sqrtLower: bigint,
  sqrtUpper: bigint,
  liquidity: bigint,
  roundUp: boolean,
): bigint {
  if (liquidity <= 0n || sqrtLower <= 0n || sqrtUpper <= sqrtLower) return 0n;
  const numerator1 = liquidity << 96n;
  const numerator2 = sqrtUpper - sqrtLower;
  return roundUp
    ? divUp(mulDivUp(numerator1, numerator2, sqrtUpper), sqrtLower)
    : mulDiv(numerator1, numerator2, sqrtUpper) / sqrtLower;
}

/** Token1 consumed by `liquidity` across the range (round up when asked). */
export function evmAmount1Delta(
  sqrtLower: bigint,
  sqrtUpper: bigint,
  liquidity: bigint,
  roundUp: boolean,
): bigint {
  if (liquidity <= 0n || sqrtUpper <= sqrtLower) return 0n;
  return roundUp
    ? mulDivUp(liquidity, sqrtUpper - sqrtLower, Q96)
    : mulDiv(liquidity, sqrtUpper - sqrtLower, Q96);
}

export interface EvmBasePriceInput {
  /** Base-token price in settlement units (USDC/USDT). */
  readonly basePriceSettlement: number;
  readonly settlementDecimals: number;
  readonly baseDecimals: number;
  readonly quoteIsToken0: boolean;
}

const MAX_SQRT_PRICE_X96 = (1n << 160n) - 1n;
const Q96_NUMBER = 2 ** 96;
const PRICE_DECIMALS_MAX = 36;

function priceDecimalsValid(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= PRICE_DECIMALS_MAX;
}

/** Raw token1/token0 price from the base price in settlement units. */
function evmRawPriceFromBasePrice(input: EvmBasePriceInput): number | null {
  if (!Number.isFinite(input.basePriceSettlement) || input.basePriceSettlement <= 0) return null;
  if (!priceDecimalsValid(input.settlementDecimals) || !priceDecimalsValid(input.baseDecimals)) {
    return null;
  }
  const human = input.quoteIsToken0 ? 1 / input.basePriceSettlement : input.basePriceSettlement;
  const exponent = input.quoteIsToken0
    ? input.baseDecimals - input.settlementDecimals
    : input.settlementDecimals - input.baseDecimals;
  const raw = human * 10 ** exponent;
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

/**
 * `sqrtPriceX96` for a base price in settlement units (the inverse of
 * `evmBasePriceSettlement`), or null for an unusable price/decimals pair.
 */
export function evmSqrtPriceX96FromBasePrice(input: EvmBasePriceInput): bigint | null {
  const raw = evmRawPriceFromBasePrice(input);
  if (raw === null) return null;
  const scaled = Math.round(Math.sqrt(raw) * Q96_NUMBER);
  if (!Number.isFinite(scaled) || scaled <= 0) return null;
  const sqrtPriceX96 = BigInt(scaled);
  return sqrtPriceX96 > MAX_SQRT_PRICE_X96 ? null : sqrtPriceX96;
}

/**
 * Active tick for a base price in settlement units (the floor of
 * `log(1.0001)` over the raw token1/token0 price), or null when the price maps
 * outside the canonical tick range.
 */
export function evmTickFromBasePrice(input: EvmBasePriceInput): number | null {
  const raw = evmRawPriceFromBasePrice(input);
  if (raw === null) return null;
  const tick = Math.floor(Math.log(raw) / Math.log(1.0001));
  if (!Number.isSafeInteger(tick) || tick < EVM_MIN_TICK || tick > EVM_MAX_TICK) return null;
  return tick;
}

export interface EvmSingleSidedMinimums {
  readonly amount0Min: bigint;
  readonly amount1Min: bigint;
}

export interface EvmSingleSidedMinimumInput {
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly quoteIsToken0: boolean;
  readonly quoteAmountAtomic: bigint;
}

function minimumInputValid(input: EvmSingleSidedMinimumInput): boolean {
  return (
    Number.isSafeInteger(input.tickLower) &&
    Number.isSafeInteger(input.tickUpper) &&
    input.tickLower < input.tickUpper &&
    input.quoteAmountAtomic > 0n
  );
}

function token0QuoteMinimum(
  sqrtLower: bigint,
  sqrtUpper: bigint,
  amount: bigint,
): EvmSingleSidedMinimums | null {
  const liquidity = evmLiquidityForAmount0(amount, sqrtLower, sqrtUpper);
  if (liquidity <= 0n) return null;
  const amount0Min = evmAmount0Delta(sqrtLower, sqrtUpper, liquidity, true);
  if (amount0Min <= 0n || amount0Min > amount) return null;
  return { amount0Min, amount1Min: 0n };
}

function token1QuoteMinimum(
  sqrtLower: bigint,
  sqrtUpper: bigint,
  amount: bigint,
): EvmSingleSidedMinimums | null {
  const liquidity = evmLiquidityForAmount1(amount, sqrtLower, sqrtUpper);
  if (liquidity <= 0n) return null;
  const amount1Min = evmAmount1Delta(sqrtLower, sqrtUpper, liquidity, true);
  if (amount1Min <= 0n || amount1Min > amount) return null;
  return { amount0Min: 0n, amount1Min };
}

/**
 * The exact minimum amounts a single-sided quote deposit consumes for the
 * liquidity its desired amount buys, or null when the band is invalid or the
 * amount buys no liquidity. The untouched leg's minimum stays zero, so any
 * price move into the band still fails the desired-amount check.
 */
export function evmSingleSidedQuoteMinimums(
  input: EvmSingleSidedMinimumInput,
): EvmSingleSidedMinimums | null {
  if (!minimumInputValid(input)) return null;
  const sqrtLower = evmSqrtRatioAtTick(input.tickLower);
  const sqrtUpper = evmSqrtRatioAtTick(input.tickUpper);
  if (sqrtLower === null || sqrtUpper === null || sqrtUpper <= sqrtLower) return null;
  return input.quoteIsToken0
    ? token0QuoteMinimum(sqrtLower, sqrtUpper, input.quoteAmountAtomic)
    : token1QuoteMinimum(sqrtLower, sqrtUpper, input.quoteAmountAtomic);
}
