import { Connection, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import type DLMM from "@meteora-ag/dlmm";
import type {
  RebalancePositionResponse,
  RebalanceWithDeposit,
  RebalanceWithWithdraw,
} from "@meteora-ag/dlmm";
import { dlmmClass } from "../lazy-dlmm.js";
import { BN } from "@coral-xyz/anchor";
import { SPL_TOKEN_ACCOUNT_HEADER_SLICE } from "../wallet-account-layout.js";

/**
 * Pure adapter value types, shared constants, and formatting/decoding helpers.
 *
 * Extracted from `engine/adapter-service.ts` (move-only): nothing in this
 * module performs I/O or reaches into the adapter closure, so it can be
 * imported by every `engine/adapter/*` leaf without creating a cycle.
 */

export const DEFAULT_PUBLIC_KEY = "11111111111111111111111111111111";

/** Associated-token-account rent-exempt reserve paid when creating a missing ATA (0.00203928 SOL). */
export const ATA_RENT_EXEMPT_LAMPORTS = 2_039_280;

/** Settlement landing grace: don't reclaim an ATA mint while its sale may still land. */
export const ATA_RECLAIM_SETTLEMENT_LANDING_GRACE_MS = 120_000;

export function parsePublicKeyOrNull(value: string): PublicKey | null {
  if (value.length === 0) return null;
  try {
    return new PublicKey(value);
  } catch {
    return null;
  }
}

export function parsePositiveIntegerField(value: JsonValue | undefined): number | undefined {
  const parsed = isNumberValue(value)
    ? value
    : isStringValue(value) && value.trim().length > 0
      ? Number(value)
      : Number.NaN;
  return Number.isFinite(parsed) && Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

type AtomicValue = { toString(): string };

export interface MeteoraDlmmPositionData {
  readonly totalXAmount: string;
  readonly totalYAmount: string;
  readonly totalXAmountExcludeTransferFee: BN;
  readonly totalYAmountExcludeTransferFee: BN;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly feeX: BN;
  readonly feeY: BN;
  readonly feeXExcludeTransferFee: BN;
  readonly feeYExcludeTransferFee: BN;
  readonly rewardOne: BN;
  readonly rewardTwo: BN;
  readonly rewardOneExcludeTransferFee: BN;
  readonly rewardTwoExcludeTransferFee: BN;
  readonly lastUpdatedAt: number;
  // Explorer-only fields the SDK position read carries at runtime; optional
  // so hand-built fixtures/constructions compile unchanged.
  readonly owner?: PublicKey;
  readonly feeOwner?: PublicKey;
  readonly totalClaimedFeeXAmount?: BN;
  readonly totalClaimedFeeYAmount?: BN;
  readonly positionBinData?: ReadonlyArray<{
    readonly binId: number;
    readonly positionXAmount: string;
    readonly positionYAmount: string;
    readonly positionLiquidity: string;
    readonly binLiquidity: string;
    readonly positionFeeXAmount: string;
    readonly positionFeeYAmount: string;
  }>;
}

export interface MeteoraDlmmPosition {
  readonly publicKey: PublicKey;
  readonly positionData: MeteoraDlmmPositionData;
}

export interface MeteoraDlmmBinsAround {
  readonly activeBin: number;
  readonly bins: Array<{
    readonly binId: number;
    readonly price: string;
    readonly pricePerToken?: string;
    readonly xAmount: AtomicValue;
    readonly yAmount: AtomicValue;
    readonly supply: AtomicValue;
  }>;
}

interface MeteoraDlmmRebalanceSimulation {
  readonly binArrayCost: number;
  readonly bitmapExtensionCost: number;
  readonly binArrayCount: number;
  readonly rebalancePosition: { readonly address: PublicKey };
  readonly simulationResult: { readonly actualAmountXDeposited: BN };
}

/** The subset of the Meteora client used by the adapter runtime. */
export interface MeteoraDlmmClient {
  readonly pubkey?: PublicKey;
  readonly lbPair: {
    readonly activeId: number;
    readonly binStep: number;
    readonly tokenXMint: PublicKey;
    readonly tokenYMint: PublicKey;
    readonly reserveX: PublicKey;
    readonly reserveY: PublicKey;
    readonly rewardInfos: ReadonlyArray<{ readonly mint: PublicKey; readonly vault?: PublicKey }>;
    readonly concreteFunctionType?: number;
    readonly parameters?: {
      readonly baseFactor?: number;
      readonly baseFeePowerFactor?: number;
      readonly protocolShare?: number;
    };
  };
  /** Zero-RPC local fee calculation from the already-loaded lbPair. */
  readonly getFeeInfo?: () => {
    readonly baseFeeRatePercentage?: number | { readonly toNumber: () => number };
  };
  readonly tokenX: {
    readonly publicKey: PublicKey;
    readonly mint: { readonly decimals: number };
    /** Token program that owns the mint account (Token / Token-2022). */
    readonly owner?: PublicKey;
  };
  readonly tokenY: {
    readonly publicKey: PublicKey;
    readonly mint: { readonly decimals: number };
    /** Token program that owns the mint account (Token / Token-2022). */
    readonly owner?: PublicKey;
  };
  readonly getActiveBin: (...args: Parameters<DLMM["getActiveBin"]>) => Promise<{
    readonly binId: number;
    readonly price: string;
    readonly pricePerToken?: string;
  }>;
  readonly getBinsAroundActiveBin: (
    ...args: Parameters<DLMM["getBinsAroundActiveBin"]>
  ) => Promise<MeteoraDlmmBinsAround>;
  readonly getPosition: (...args: Parameters<DLMM["getPosition"]>) => Promise<MeteoraDlmmPosition>;
  readonly getPositionsByUserAndLbPair: (
    ...args: Parameters<DLMM["getPositionsByUserAndLbPair"]>
  ) => Promise<{ readonly userPositions: ReadonlyArray<MeteoraDlmmPosition> }>;
  readonly refetchStates: (...args: Parameters<DLMM["refetchStates"]>) => Promise<void>;
  simulateRebalancePosition(
    positionAddress: PublicKey,
    positionData: MeteoraDlmmPositionData,
    shouldClaimFee: boolean,
    shouldClaimReward: boolean,
    deposits: RebalanceWithDeposit[],
    withdraws: RebalanceWithWithdraw[],
  ): Promise<{
    readonly binArrayCost: number;
    readonly bitmapExtensionCost: number;
    readonly binArrayCount: number;
    readonly rebalancePosition: { readonly address: PublicKey };
    readonly simulationResult: { readonly actualAmountXDeposited: BN };
  }>;
  rebalancePosition(
    simulation: {
      readonly binArrayCost: number;
      readonly bitmapExtensionCost: number;
      readonly binArrayCount: number;
      readonly rebalancePosition: { readonly address: PublicKey };
      readonly simulationResult: { readonly actualAmountXDeposited: BN };
    },
    maxActiveBinSlippage: BN,
    rentPayer?: PublicKey,
    slippage?: number,
  ): Promise<{
    readonly initBinArrayInstructions: ReadonlyArray<TransactionInstruction>;
    readonly rebalancePositionInstruction: ReadonlyArray<TransactionInstruction>;
  }>;
  readonly initializePositionAndAddLiquidityByStrategy: (
    ...args: Parameters<DLMM["initializePositionAndAddLiquidityByStrategy"]>
  ) => Promise<Transaction>;
  readonly removeLiquidity: (
    ...args: Parameters<DLMM["removeLiquidity"]>
  ) => Promise<Transaction[]>;
  closePositionIfEmpty(args: {
    owner: PublicKey;
    position: MeteoraDlmmPosition;
  }): Promise<Transaction | null>;
  claimSwapFee(args: { owner: PublicKey; position: MeteoraDlmmPosition }): Promise<Transaction[]>;
  claimAllLMRewards(args: {
    owner: PublicKey;
    positions: MeteoraDlmmPosition[];
  }): Promise<Transaction[]>;
}

/**
 * Immutable per-pool metadata extracted from a DLMM client.
 *
 * A full `DLMM` instance owns an Anchor `Program` (~0.6 MB). The engine scans
 * tens of pools per cycle, so retaining every instance for the TTL cost ~176 MB
 * on a small VPS. Most repeat reads only need these values — which never change
 * on-chain — so they are cached in a bounded map and the full clients are kept
 * in a small LRU active set (see DLMM_CLIENT_CACHE_MAX).
 */
export interface PoolImmutableMeta {
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly tokenXDecimals: number;
  readonly tokenYDecimals: number;
  readonly tokenXProgramId: string;
  readonly tokenYProgramId: string;
  readonly reserveX: string;
  readonly reserveY: string;
  readonly binStep: number;
  readonly baseFactor: number | null;
  readonly baseFeePowerFactor: number | null;
  readonly protocolShare: number | null;
  /** Exact local base-fee fraction (e.g. 0.0025 = 25 bps) when derivable. */
  readonly baseFeeRate: number | null;
}

export const RPC_RETRY_OPTIONS = {
  maxRetries: 1,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  rateLimitBaseDelayMs: 5_000,
} as const;
export const DELTA_SNAPSHOT_RATE_LIMIT_MAX_RETRIES = 3;
export const DELTA_SNAPSHOT_RATE_LIMIT_BASE_DELAY_MS = 150;
export const DELTA_SNAPSHOT_RATE_LIMIT_MAX_DELAY_MS = 1_000;
export const RPC_MIN_INTERVAL_MS = 50;
export const RPC_REQUEST_TIMEOUT_MS = 15_000;
export const CONFIRMATION_POLL_BACKOFF_MS = [300, 600, 1_200, 1_500] as const;
export const CONFIRMATION_TIMEOUT_MS = 60_000;
export const CONFIRMATION_BLOCK_HEIGHT_CHECK_EVERY_POLLS = 4;
export const MINT_DECIMALS_BATCH_SIZE = 100;

/** BR25a: 72-byte SPL token-account header slice request config. */
// SAFETY: web3's _buildArgs spreads the config object verbatim into the RPC
// params; GetTokenAccountsByOwnerConfig omits dataSlice from its public type
// even though getTokenAccountsByOwner accepts and forwards it at runtime.
export const TOKEN_ACCOUNT_HEADER_CONFIG = {
  dataSlice: { ...SPL_TOKEN_ACCOUNT_HEADER_SLICE },
} as Parameters<Connection["getTokenAccountsByOwner"]>[2];
// SAFETY: same web3 config-spread boundary as TOKEN_ACCOUNT_HEADER_CONFIG —
// encoding is forwarded verbatim to JSON-RPC.
export const TOKEN_ACCOUNT_BASE64_CONFIG = {
  encoding: "base64",
} as Parameters<Connection["getTokenAccountsByOwner"]>[2];
// Bounded post-mutation fill-proof reads: a proven-bad verdict must repeat
// across every attempt before it fails the mutation (one lagging read must
// never reap a funded position), and an unreadable position fails open.
// Reads are spaced so post-confirm RPC visibility lag clears between attempts.
export const FILL_VERIFY_RETRY_DELAYS_MS = [100, 200, 400, 700, 1000] as const;
export const FILL_VERIFY_MAX_READS = FILL_VERIFY_RETRY_DELAYS_MS.length + 1;
export const MAX_SWAP_QUOTE_AGE_MS = 30_000;
export const HARD_MAX_SWAP_SLIPPAGE_BPS = 50;
export {
  HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS,
  HARD_MAX_SWAP_PRICE_IMPACT_BPS,
} from "../constants.js";

// Atomic rebalance (SDK rebalancePosition): the position's full on-chain
// liquidity is withdrawn and redeposited into the target range inside a single
// instruction, so the position account — and its identity — is preserved.
export const REBALANCE_WITHDRAW_BPS = 10_000;
// Bounds sim→exec drift on the SDK-quoted deposit/withdraw amounts (percent).
export const REBALANCE_SLIPPAGE_PERCENT = 10;
// initializeBinArray instructions are small; a conservative chunk keeps the
// init transaction well under the size limit.
export const MAX_INIT_BIN_ARRAY_IXS_PER_TX = 8;

export interface AtomicRebalancePlan {
  readonly deposits: RebalanceWithDeposit[];
  readonly withdraws: RebalanceWithWithdraw[];
}

export function formatTokenAmount(amount: bigint, decimals: number): string {
  return (Number(amount) / 10 ** decimals).toFixed(Math.min(decimals, 6));
}

/**
 * Concrete owner type for JSON-decoded external data (RPC parsers, Data API
 * responses). Decoders at each I/O boundary parse raw values into this
 * contract instead of narrowing `unknown` with ad hoc `typeof` checks.
 */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/** Mint → USD price lookup produced by `fetchTokenPrices`. */
export type TokenPriceMap = Readonly<Record<string, number>>;

/** Fail-closed empty price map for the all-or-nothing fetch fallback. */
export const EMPTY_TOKEN_PRICES: TokenPriceMap = Object.create(null);

/** Known-mint decimals lookup (SOL, USDC, USDT, …). */
export type KnownMintDecimals = ReadonlyMap<string, { symbol: string; decimals: number }>;

/** HTTP request headers keyed by header name. */
/** Outbound JSON headers: content type always sent; key/auth legs set conditionally per endpoint. */
export type RequestHeaders = {
  "Content-Type": string;
  "x-api-key"?: string;
  Authorization?: string;
};

const OBJECT_TAG = "[object Object]";
export const NUMBER_TAG = "[object Number]";
export const STRING_TAG = "[object String]";
const BOOLEAN_TAG = "[object Boolean]";

export function isObject<T>(v: T): v is T & JsonObject {
  return v !== null && Object.prototype.toString.call(v) === OBJECT_TAG;
}

export function trimOldestCacheEntries<Key, Value>(
  cache: Map<Key, Value>,
  maxEntries: number,
): void {
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) return;
    cache.delete(oldest);
  }
}

/** True when the value is a runtime number (JSON-decoded primitives only). */
export function isNumberValue(v: JsonValue | undefined): v is number {
  return v !== undefined && Object.prototype.toString.call(v) === NUMBER_TAG;
}

/** True when the value is a runtime string (JSON-decoded primitives only). */
export function isStringValue(v: JsonValue | undefined): v is string {
  return v !== undefined && Object.prototype.toString.call(v) === STRING_TAG;
}

export function isBooleanValue(v: JsonValue | undefined): v is boolean {
  return v !== undefined && Object.prototype.toString.call(v) === BOOLEAN_TAG;
}

export interface RevenueShareResult {
  platformFeeX: number;
  platformFeeY: number;
  operatorFeeX: number;
  operatorFeeY: number;
  netFeeX: number;
  netFeeY: number;
  amountToTransferX: number;
  amountToTransferY: number;
  isCircular: boolean;
}

/** Calculates operator and platform fee shares from a collected fee amount. */
export function calculateRevenueShare(
  feeX: number,
  feeY: number,
  platformFeeRate: number | undefined,
  revenueShareEnabled: boolean,
  revenueShareOperatorPct: number,
  feeWallet: string | null,
  operatorWalletAddress: string,
): RevenueShareResult {
  let platformFeeX = 0;
  let platformFeeY = 0;
  let operatorFeeX = 0;
  let operatorFeeY = 0;
  let netFeeX = feeX;
  let netFeeY = feeY;
  let amountToTransferX = 0;
  let amountToTransferY = 0;
  let isCircular = false;

  if (platformFeeRate && platformFeeRate > 0 && platformFeeRate <= 1) {
    platformFeeX = Math.floor(feeX * platformFeeRate);
    platformFeeY = Math.floor(feeY * platformFeeRate);

    if (revenueShareEnabled) {
      const clampedPct = Math.max(0, Math.min(revenueShareOperatorPct, 100));
      const operatorPct = clampedPct / 100;
      operatorFeeX = Math.floor(platformFeeX * operatorPct);
      operatorFeeY = Math.floor(platformFeeY * operatorPct);
    }

    netFeeX = feeX - platformFeeX;
    netFeeY = feeY - platformFeeY;

    isCircular = !!feeWallet && operatorWalletAddress === feeWallet;

    if (!isCircular && feeWallet) {
      amountToTransferX = platformFeeX - operatorFeeX;
      amountToTransferY = platformFeeY - operatorFeeY;
    }
  }

  return {
    platformFeeX,
    platformFeeY,
    operatorFeeX,
    operatorFeeY,
    netFeeX,
    netFeeY,
    amountToTransferX,
    amountToTransferY,
    isCircular,
  };
}

export type DlmmCreate = (...args: Parameters<typeof DLMM.create>) => Promise<MeteoraDlmmClient>;
export type DlmmCreateMultiple = (
  connection: Connection,
  poolAddresses: PublicKey[],
) => Promise<MeteoraDlmmClient[]>;

function decimalLikeToNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) === "[object Number]") {
    // SAFETY: the Number tag check above establishes a runtime number.
    const num = value as number;
    return Number.isFinite(num) ? num : null;
  }
  if (value === null || !(value instanceof Object)) return null;
  // SAFETY: the object guard above establishes a record with an optional toNumber method.
  const toNumber = (value as { readonly toNumber?: () => number }).toNumber;
  if (Object.prototype.toString.call(toNumber) !== "[object Function]") return null;
  try {
    // SAFETY: the Function tag check above establishes callable toNumber.
    const num = (toNumber as () => number).call(value);
    return Number.isFinite(num) ? num : null;
  } catch {
    return null;
  }
}

function feeRateFromPercentage<T>(value: T): number | null {
  const pct = decimalLikeToNumber(value);
  if (pct === null || pct <= 0 || pct >= 100) return null;
  return pct / 100;
}

function baseFeeRateFromGetFeeInfo(dlmm: Pick<MeteoraDlmmClient, "getFeeInfo">): number | null {
  try {
    return feeRateFromPercentage(dlmm.getFeeInfo?.()?.baseFeeRatePercentage);
  } catch {
    return null;
  }
}

/**
 * Exact local base-fee FRACTION (e.g. 0.0025 = 25 bps) from the loaded DLMM
 * client's zero-RPC `getFeeInfo()` (preferred) or `DLMM.calculateFeeInfo`
 * over `lbPair.parameters`. Null when the client exposes neither, so callers
 * fall back to the crude `0.0025 + binStep/1e4` heuristic. This is only a
 * better MODELED fee rate — `hasMeasuredFees` remains Data-API-only.
 */
export function resolveDlmmBaseFeeRate(
  dlmm: Pick<MeteoraDlmmClient, "getFeeInfo" | "lbPair">,
): number | null {
  const fromClient = baseFeeRateFromGetFeeInfo(dlmm);
  if (fromClient !== null) return fromClient;
  const params = dlmm.lbPair.parameters;
  if (params?.baseFactor === undefined) return null;
  try {
    const info = dlmmClass().calculateFeeInfo(
      params.baseFactor,
      dlmm.lbPair.binStep,
      params.baseFeePowerFactor ?? 0,
    );
    return feeRateFromPercentage(info.baseFeeRatePercentage);
  } catch {
    return null;
  }
}

function isSdkRebalanceResponse(
  value: MeteoraDlmmRebalanceSimulation | RebalancePositionResponse,
): value is RebalancePositionResponse {
  return "rebalancePosition" in value && "simulationResult" in value;
}

/**
 * Wrap an SDK client's `rebalancePosition` with the simulation-shape guard
 * the adapter's truncated simulation type requires, delegating to the SDK
 * method with the full simulation response. The SDK method is captured
 * (bound) BEFORE the wrapper replaces it on the client — resolving
 * `client.rebalancePosition` inside the wrapper after assignment recursed
 * into the wrapper itself until stack overflow (100% of live rebalances).
 */
export function wrapSdkRebalancePosition<T extends Pick<DLMM, "rebalancePosition">>(
  client: T,
): Omit<T, "rebalancePosition"> & Pick<MeteoraDlmmClient, "rebalancePosition"> {
  const sdkRebalancePosition = client.rebalancePosition.bind(client);
  return Object.assign(client, {
    rebalancePosition: async (
      simulation: MeteoraDlmmRebalanceSimulation,
      maxActiveBinSlippage: BN,
      rentPayer?: PublicKey,
      slippage?: number,
    ) => {
      if (!isSdkRebalanceResponse(simulation)) {
        throw new Error("Invalid SDK rebalance simulation response");
      }
      return sdkRebalancePosition(simulation, maxActiveBinSlippage, rentPayer, slippage);
    },
  });
}
