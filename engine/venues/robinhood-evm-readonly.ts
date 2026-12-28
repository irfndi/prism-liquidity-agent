/**
 * Read-only Robinhood Chain EVM pool adapter.
 *
 * Reads a Uniswap-v3-style concentrated-liquidity pool through the read-only
 * EVM `ChainContext` (`eth_call` only) and normalizes it into the existing
 * `VenuePoolSnapshot` + `PoolFacts` shapes behind the read-only subset of the
 * `VenueExecutionAdapter` contract. No signer, no transaction construction, no
 * submission and no database writes.
 *
 * Fields the Robinhood Chain RPC does not expose are explicitly `null`, never
 * a fabricated zero:
 *   - TVL USD, 24h volume, 24h fees, APR and token USD prices (no indexer or
 *     Data API on plain chain RPC) — `tvlUsd`/`volume24hUsd`/`fees24hUsd`/
 *     `aprPct`/`priceUsd` are null and `statsSource` is `"unknown"`, so the
 *     measured-volume/measured-fee gates fail closed.
 *   - `netDriftBps` (no historical snapshot in this slice) — null, and
 *     `driftGateRejectedFromFacts` rejects on unknown drift.
 *   - bin-only facts (active/lower/upper bin, bin step, bin utilization) —
 *     null because the venue descriptor is a concentrated-tick venue.
 *   - safety metadata (blacklist/verified/freeze/pause) — null until the
 *     permission family decodes token restriction flags.
 *
 * The pool ABI is the standard CLMM surface: `token0()`, `token1()`, `fee()`,
 * `tickSpacing()`, `slot0()`, `liquidity()`, plus ERC-20 `decimals()` and
 * `symbol()`.
 */
import type {
  EvmReadOnlyChainContext,
  VenueReadOnlyAdapter,
  VenueReadRange,
} from "../chain-context.js";
import type { PoolFacts } from "../pool-facts.js";
import { projectPoolFacts } from "../pool-facts.js";
import { venueById } from "../venue.js";
import type {
  VenueLiquidityState,
  VenuePoolSafety,
  VenuePoolSnapshot,
  VenuePoolToken,
} from "../venue-model.js";
import {
  ROBINHOOD_MAINNET_CHAIN_ID,
  ROBINHOOD_STOCK_TOKEN_DECIMALS,
  ROBINHOOD_TESTNET_CHAIN_ID,
  createRobinhoodEvmChainContext,
  parseEvmAddress,
  type EvmRpcFetch,
  type RobinhoodNetwork,
} from "../chains/robinhood.js";
import { robinhoodDescriptorGuardKernel } from "../blood-robinhood-kernels.js";

const ROBINHOOD_EVM_VENUE_ID = "robinhood-evm" as const;

const SELECTORS = {
  token0: "0x0dfe1681",
  token1: "0xd21220a7",
  fee: "0xddca3f43",
  tickSpacing: "0xd0c93a7c",
  slot0: "0x3850c7bd",
  liquidity: "0x1a686502",
  decimals: "0x313ce567",
  symbol: "0x95d89b41",
} as const;

const U64_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const INT24_MIN = -8_388_608;
const INT24_MAX = 8_388_607;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const Q96 = 1n << 96n;

const UNKNOWN_SAFETY: VenuePoolSafety = {
  blacklisted: null,
  verifiedX: null,
  verifiedY: null,
  freezeDisabledX: null,
  freezeDisabledY: null,
  hasWarning: null,
};

const UNAVAILABLE_WARNINGS: ReadonlyArray<string> = [
  "Robinhood Chain RPC has no indexer: TVL, 24h volume, 24h fees, APR and token USD prices are null",
  "no historical snapshot in this read-only slice: netDriftBps is null and the drift gate fails closed",
  "safety metadata (blacklist/verified/freeze) is not decoded by this read-only adapter",
];

function wordAt(hex: string | null, index: number): string | null {
  if (hex === null) return null;
  const body = hex.startsWith("0x") ? hex.slice(2) : hex;
  const start = index * 64;
  if (body.length < start + 64) return null;
  const word = body.slice(start, start + 64);
  return /^[0-9a-fA-F]{64}$/.test(word) ? word : null;
}

function wordUint(hex: string | null, index: number): bigint | null {
  const word = wordAt(hex, index);
  if (word === null) return null;
  try {
    return BigInt(`0x${word}`);
  } catch {
    return null;
  }
}

function wordSigned(hex: string | null, index: number): bigint | null {
  const unsigned = wordUint(hex, index);
  if (unsigned === null) return null;
  return unsigned >= 1n << 255n ? unsigned - (1n << 256n) : unsigned;
}

function safeNumber(value: bigint | null): number | null {
  if (value === null || value < -U64_MAX || value > U64_MAX) return null;
  return Number(value);
}

function decodeAddressWord(hex: string | null, index: number): string | null {
  const word = wordAt(hex, index);
  if (word === null) return null;
  const address = parseEvmAddress(`0x${word.slice(24)}`);
  return address === ZERO_ADDRESS ? null : address;
}

function decodeInt24Word(hex: string | null, index: number): number | null {
  const signed = safeNumber(wordSigned(hex, index));
  if (signed === null || signed < INT24_MIN || signed > INT24_MAX) return null;
  return signed;
}

function decodeUintWord(hex: string | null, index: number): number | null {
  const value = safeNumber(wordUint(hex, index));
  return value === null || value < 0 ? null : value;
}

/** ABI-encoded dynamic string, with a bytes32 fallback for legacy symbols. */
// oxlint-disable-next-line complexity -- ABI string offset/length bounds walk.
function decodeStringResult(hex: string | null): string | null {
  if (hex === null) return null;
  const body = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!/^[0-9a-fA-F]*$/.test(body)) return null;
  if (body.length === 64) {
    const text = Buffer.from(body, "hex").toString("utf8").replace(/\0+$/u, "").trim();
    return text.length > 0 ? text : null;
  }
  const offset = wordUint(hex, 0);
  if (offset === null || offset > BigInt(body.length / 2)) return null;
  const offsetChars = Number(offset) * 2;
  if (offsetChars + 64 > body.length) return null;
  const lengthWord = body.slice(offsetChars, offsetChars + 64);
  let length: number;
  try {
    const parsed = BigInt(`0x${lengthWord}`);
    if (parsed > 256n) return null;
    length = Number(parsed);
  } catch {
    return null;
  }
  const dataStart = offsetChars + 64;
  if (dataStart + length * 2 > body.length) return null;
  const text = Buffer.from(body.slice(dataStart, dataStart + length * 2), "hex")
    .toString("utf8")
    .trim();
  return text.length > 0 ? text : null;
}

/**
 * Human tokenY-per-tokenX price from Uniswap v3 `sqrtPriceX96` and token
 * decimals. Null whenever decimals are unknown or the result is unusable.
 */
// oxlint-disable-next-line complexity -- guarded sqrt-price/decimals conversion at the ABI boundary.
export function priceFromSqrtPriceX96(
  sqrtPriceX96: bigint,
  decimalsX: number | null,
  decimalsY: number | null,
): number | null {
  if (decimalsX === null || decimalsY === null) return null;
  if (!Number.isInteger(decimalsX) || decimalsX < 0 || decimalsX > 255) return null;
  if (!Number.isInteger(decimalsY) || decimalsY < 0 || decimalsY > 255) return null;
  if (sqrtPriceX96 <= 0n) return null;
  const decimalShift = decimalsX - decimalsY;
  const numerator = sqrtPriceX96 * sqrtPriceX96;
  const denominator = Q96 * Q96;
  const shiftedNumerator = decimalShift >= 0 ? numerator * 10n ** BigInt(decimalShift) : numerator;
  const shiftedDenominator =
    decimalShift >= 0 ? denominator : denominator * 10n ** BigInt(-decimalShift);
  const price = bigintRatioToFraction(shiftedNumerator, shiftedDenominator);
  return price !== null && price > 0 ? price : null;
}

/** Ratio of two positive bigints as a double with ~64 bits of significant precision. */
function bigintRatioToFraction(numerator: bigint, denominator: bigint): number | null {
  if (numerator <= 0n || denominator <= 0n) return null;
  const bitDifference = numerator.toString(2).length - denominator.toString(2).length;
  const scale = 64 - bitDifference;
  const scaledNumerator = scale >= 0 ? numerator << BigInt(scale) : numerator;
  const scaledDenominator = scale >= 0 ? denominator : denominator << BigInt(-scale);
  const quotient = Number(scaledNumerator / scaledDenominator);
  const ratio = quotient * 2 ** -scale;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : null;
}

interface EvmTokenMetadata {
  readonly symbol: string | null;
  readonly decimals: number | null;
}

async function readTokenMetadata(
  chain: EvmReadOnlyChainContext,
  token: string,
): Promise<EvmTokenMetadata> {
  const [decimalsHex, symbolHex] = await Promise.all([
    chain.call(token, SELECTORS.decimals),
    chain.call(token, SELECTORS.symbol),
  ]);
  const decimals = decodeUintWord(decimalsHex, 0);
  return {
    decimals: decimals !== null && decimals <= 255 ? decimals : null,
    symbol: decodeStringResult(symbolHex),
  };
}

interface Slot0 {
  readonly sqrtPriceX96: bigint;
  readonly tick: number;
}

function decodeSlot0(hex: string | null): Slot0 | null {
  const sqrtPriceX96 = wordUint(hex, 0);
  const tick = decodeInt24Word(hex, 1);
  if (sqrtPriceX96 === null || sqrtPriceX96 <= 0n || tick === null) return null;
  return { sqrtPriceX96, tick };
}

interface RobinhoodEvmPoolRead {
  readonly snapshot: VenuePoolSnapshot;
  readonly facts: PoolFacts;
}

interface RobinhoodEvmPoolOptions {
  readonly now?: (() => number) | undefined;
  readonly range?: VenueReadRange | undefined;
}

function tokenRead(address: string, metadata: EvmTokenMetadata): VenuePoolToken {
  return {
    mint: address,
    symbol: metadata.symbol,
    decimals: metadata.decimals,
    priceUsd: null,
  };
}

/**
 * Read one EVM CLMM pool and project both `VenuePoolSnapshot` and `PoolFacts`.
 * Returns null when the address is invalid, the chain-id guard fails, or the
 * identity/geometry reads (tokens, slot0, tick spacing) are unavailable.
 */
// oxlint-disable-next-line complexity -- fail-closed multi-field pool read boundary.
async function readRobinhoodEvmPool(
  chain: EvmReadOnlyChainContext,
  poolAddress: string,
  options: RobinhoodEvmPoolOptions = {},
): Promise<RobinhoodEvmPoolRead | null> {
  const pool = parseEvmAddress(poolAddress);
  if (pool === null) return null;
  const network =
    chain.eip155ChainId === ROBINHOOD_MAINNET_CHAIN_ID
      ? "mainnet"
      : chain.eip155ChainId === ROBINHOOD_TESTNET_CHAIN_ID
        ? "testnet"
        : null;
  if (network === null) return null;
  const descriptorOk = await robinhoodDescriptorGuardKernel({
    network,
    eip155ChainId: chain.eip155ChainId,
    nativeAssetDecimals: chain.nativeAsset.decimals,
    stockTokenDecimals: ROBINHOOD_STOCK_TOKEN_DECIMALS,
  });
  if (!descriptorOk) return null;
  const [token0Hex, token1Hex, feeHex, tickSpacingHex, slot0Hex, liquidityHex] = await Promise.all([
    chain.call(pool, SELECTORS.token0),
    chain.call(pool, SELECTORS.token1),
    chain.call(pool, SELECTORS.fee),
    chain.call(pool, SELECTORS.tickSpacing),
    chain.call(pool, SELECTORS.slot0),
    chain.call(pool, SELECTORS.liquidity),
  ]);
  const token0 = decodeAddressWord(token0Hex, 0);
  const token1 = decodeAddressWord(token1Hex, 0);
  const tickSpacing = decodeInt24Word(tickSpacingHex, 0);
  const slot0 = decodeSlot0(slot0Hex);
  if (
    token0 === null ||
    token1 === null ||
    tickSpacing === null ||
    tickSpacing <= 0 ||
    slot0 === null
  ) {
    return null;
  }
  const feeRatePpm = decodeUintWord(feeHex, 0);
  const activeLiquidity = wordUint(liquidityHex, 0);
  const [meta0, meta1] = await Promise.all([
    readTokenMetadata(chain, token0),
    readTokenMetadata(chain, token1),
  ]);
  const currentPrice = priceFromSqrtPriceX96(slot0.sqrtPriceX96, meta0.decimals, meta1.decimals);

  const liquidity: VenueLiquidityState = {
    kind: "ticks",
    currentTick: slot0.tick,
    tickSpacing,
    sqrtPriceX64: null,
    sqrtPriceX96: slot0.sqrtPriceX96.toString(),
    activeLiquidity: activeLiquidity === null ? null : activeLiquidity.toString(),
    feeTierPpm: feeRatePpm,
    adaptiveFee: null,
  };

  const venue = venueById(ROBINHOOD_EVM_VENUE_ID);
  const snapshot: VenuePoolSnapshot = {
    venue: venue.id,
    poolAddress: pool,
    programId: venue.programId,
    tokenX: tokenRead(token0, meta0),
    tokenY: tokenRead(token1, meta1),
    tvlUsd: null,
    volume24hUsd: null,
    fees24hUsd: null,
    aprPct: null,
    feeRatePpm,
    statsSource: "unknown",
    safety: UNKNOWN_SAFETY,
    liquidity,
    warnings: UNAVAILABLE_WARNINGS,
    observedAt: (options.now ?? Date.now)(),
    source: "robinhood-evm-rpc:eth_call",
  };

  const facts = projectPoolFacts({
    venue: venue.id,
    currentPrice,
    currentTick: slot0.tick,
    tickSpacing,
    lowerTick: options.range?.lowerTick ?? null,
    upperTick: options.range?.upperTick ?? null,
  });

  return { snapshot, facts };
}

export interface RobinhoodEvmAdapterOptions {
  readonly rpcUrl?: string | undefined;
  readonly network?: RobinhoodNetwork | undefined;
  readonly fetchImpl?: EvmRpcFetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

function usableRpcUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? trimmed : null;
  } catch {
    return null;
  }
}

function resolveRpcUrl(options: RobinhoodEvmAdapterOptions): string | null {
  const explicit = usableRpcUrl(options.rpcUrl);
  if (explicit !== null) return explicit;
  const env = options.env ?? process.env;
  return usableRpcUrl(env["ROBINHOOD_RPC_URL"]);
}

/**
 * Build the read-only Robinhood EVM venue adapter. Returns null when no RPC
 * URL is configured (`ROBINHOOD_RPC_URL` or the explicit option) so callers
 * see an unconfigured chain as unavailable rather than a fabricated chain.
 */
export function createRobinhoodEvmReadOnlyAdapter(
  options: RobinhoodEvmAdapterOptions = {},
): VenueReadOnlyAdapter<EvmReadOnlyChainContext> | null {
  const rpcUrl = resolveRpcUrl(options);
  if (rpcUrl === null) return null;
  const base = options.network === undefined ? { rpcUrl } : { rpcUrl, network: options.network };
  const withFetch =
    options.fetchImpl === undefined ? base : { ...base, fetchImpl: options.fetchImpl };
  const withTimeout =
    options.timeoutMs === undefined ? withFetch : { ...withFetch, timeoutMs: options.timeoutMs };
  const chain = createRobinhoodEvmChainContext(withTimeout);
  const now = options.now ?? Date.now;
  const read = (
    poolAddress: string,
    range?: VenueReadRange,
  ): Promise<RobinhoodEvmPoolRead | null> => {
    const readOptions: RobinhoodEvmPoolOptions = range === undefined ? { now } : { now, range };
    return readRobinhoodEvmPool(chain, poolAddress, readOptions);
  };
  return {
    venue: ROBINHOOD_EVM_VENUE_ID,
    chain,
    getPool: async (poolAddress) => (await read(poolAddress))?.snapshot ?? null,
    readPoolFacts: async (poolAddress, range) => (await read(poolAddress, range))?.facts ?? null,
  };
}
