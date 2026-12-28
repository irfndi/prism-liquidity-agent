// Independent BigInt reference for the Robinhood Chain pure integer kernels
// (`native/blood/robinhood_kernels.blood`). This chain has no legacy TypeScript
// oracle in the repo, so this reference is the fixture generator's companion
// spec (docs/robinhood-chain.md) and the parity gate checks the Blood port
// against it. It stays out of production code.

export const ROBINHOOD_MAINNET_CHAIN_ID = 4663;
export const ROBINHOOD_TESTNET_CHAIN_ID = 46630;
export const STOCK_TOKEN_DECIMALS = 18;
export const SECONDS_PER_DAY = 86_400n;
export const U256_MAX = (1n << 256n) - 1n;

export function eip1559FeeCapOk(
  baseFeePerGas: bigint,
  maxPriorityFeePerGas: bigint,
  maxFeePerGas: bigint,
): boolean {
  if (maxFeePerGas < baseFeePerGas) return false;
  return maxPriorityFeePerGas <= maxFeePerGas - baseFeePerGas;
}

export function eip1559EffectivePriorityFee(
  baseFeePerGas: bigint,
  maxPriorityFeePerGas: bigint,
  maxFeePerGas: bigint,
): bigint {
  if (maxFeePerGas < baseFeePerGas) return 0n;
  const headroom = maxFeePerGas - baseFeePerGas;
  return maxPriorityFeePerGas < headroom ? maxPriorityFeePerGas : headroom;
}

export function eip1559MaxTxFeeWithinBudget(
  gasLimit: bigint,
  maxFeePerGas: bigint,
  feeBudgetWei: bigint,
): boolean {
  if (gasLimit === 0n) return true;
  return maxFeePerGas <= feeBudgetWei / gasLimit;
}

export function stockDecimalsOk(decimals: number): boolean {
  return decimals === STOCK_TOKEN_DECIMALS;
}

export function stockWholeToBaseUnits(wholeUnits: bigint, decimals: number): bigint | null {
  if (decimals > 77) return null;
  const scale = 10n ** BigInt(decimals);
  const amount = wholeUnits * scale;
  return amount > U256_MAX ? null : amount;
}

export function stockLotFloor(amountBaseUnits: bigint, lotSizeBaseUnits: bigint): bigint {
  if (lotSizeBaseUnits === 0n) return 0n;
  return amountBaseUnits / lotSizeBaseUnits;
}

export function stockLotRemainder(amountBaseUnits: bigint, lotSizeBaseUnits: bigint): bigint {
  if (lotSizeBaseUnits === 0n) return 0n;
  return amountBaseUnits % lotSizeBaseUnits;
}

export function stockLotOrderBaseUnits(lots: bigint, lotSizeBaseUnits: bigint): bigint | null {
  const amount = lots * lotSizeBaseUnits;
  return amount > U256_MAX ? null : amount;
}

export function unixWeekdayUtc(nowUtcSecs: bigint): number {
  return Number((nowUtcSecs / SECONDS_PER_DAY + 3n) % 7n);
}

export function equityWeekdayUtc(nowUtcSecs: bigint): boolean {
  return unixWeekdayUtc(nowUtcSecs) < 5;
}

export function marketWindowOpen(
  nowUtcSecs: bigint,
  openUtcSecs: bigint,
  closeUtcSecs: bigint,
): boolean {
  if (openUtcSecs >= closeUtcSecs) return false;
  return nowUtcSecs >= openUtcSecs && nowUtcSecs < closeUtcSecs;
}

export function equitySessionOpen(
  nowUtcSecs: bigint,
  openUtcSecs: bigint,
  closeUtcSecs: bigint,
): boolean {
  return equityWeekdayUtc(nowUtcSecs) && marketWindowOpen(nowUtcSecs, openUtcSecs, closeUtcSecs);
}

export function marketSessionOpen(
  nowUtcSecs: bigint,
  openUtcSecs: bigint,
  closeUtcSecs: bigint,
  venueAlwaysOpen: boolean,
): boolean {
  if (venueAlwaysOpen) return true;
  return equitySessionOpen(nowUtcSecs, openUtcSecs, closeUtcSecs);
}

export function robinhoodChainIdOk(chainId: bigint): boolean {
  return (
    chainId === BigInt(ROBINHOOD_MAINNET_CHAIN_ID) || chainId === BigInt(ROBINHOOD_TESTNET_CHAIN_ID)
  );
}

export function robinhoodDescriptorOk(
  networkCode: number,
  eip155ChainId: bigint,
  nativeDecimals: number,
  stockTokenDecimals: number,
): boolean {
  if (networkCode !== 0 && networkCode !== 1) return false;
  const expected = networkCode === 0 ? ROBINHOOD_MAINNET_CHAIN_ID : ROBINHOOD_TESTNET_CHAIN_ID;
  return (
    eip155ChainId === BigInt(expected) &&
    nativeDecimals === 18 &&
    stockTokenDecimals === STOCK_TOKEN_DECIMALS
  );
}

export interface RobinhoodPermissionFlags {
  readonly known: boolean;
  readonly paused: boolean;
  readonly frozen: boolean;
  readonly blacklisted: boolean;
  readonly whitelistRequired: boolean;
  readonly whitelisted: boolean;
  readonly transferAgentBlocked: boolean;
  readonly jurisdictionBlocked: boolean;
}

export function robinhoodTransferRestrictionAllows(flags: RobinhoodPermissionFlags): boolean {
  if (
    !flags.known ||
    flags.paused ||
    flags.frozen ||
    flags.blacklisted ||
    flags.transferAgentBlocked ||
    flags.jurisdictionBlocked
  ) {
    return false;
  }
  if (flags.whitelistRequired) return flags.whitelisted;
  return true;
}
