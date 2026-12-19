import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PACKET_DATA_SIZE,
  PublicKey,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
  type AccountInfo,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import DLMM, {
  buildLiquidityStrategyParameters,
  getLiquidityStrategyParameterBuilder,
  ConcreteFunctionType,
  StrategyType,
  MAX_ACTIVE_BIN_SLIPPAGE,
  type RebalanceWithDeposit,
  type RebalanceWithWithdraw,
  type RebalancePositionResponse,
  type StrategyParameters,
} from "@meteora-ag/dlmm";
import { BN } from "@coral-xyz/anchor";
import { Effect, Layer } from "effect";
import {
  AdapterService,
  type AdapterApi,
  type AtaRentReclaimOptions,
  type AtaRentReclaimResult,
  type DiscoveredPool,
  type FeeConversionLegResult,
  type PreparedSwap,
  type SwapQuote,
  type SwapRequest,
  type SwapSimulation,
  type SwapStatus,
} from "./services.js";
import { ConfigService, parseRpcPoolUrls } from "./config-service.js";
import { splitTwoSidedEntryLegsUsd } from "./entry-sizing.js";
import { DbService } from "./services.js";
import {
  loadPersistedCache,
  savePersistedCache,
  isMintPrefixSymbol,
  shouldRefresh,
  TOKEN_META_CACHE_NAMESPACE,
  type CacheEntry,
} from "./token-metadata-cache.js";
import {
  effectGetOpenPositions,
  PositionCrawlCache,
  type OpenPosition,
} from "./datapi-position-service.js";
import {
  AdapterError,
  PositionCloseError,
  PositionEnterError,
  TxConfirmError,
  TxUnresolvedError,
  underlyingErrorMessage,
} from "./errors.js";
import { DiscoverPoolsError } from "./errors.js";
import { SwapQuoteError, SwapValidationError } from "./errors.js";
import { createLogger } from "./logger.js";
import { addBoundedSet } from "./bounded-collections.js";
import { BoundedTtlMap } from "./bounded-ttl-map.js";
import { isStableOrSol } from "./market-gate.js";
import { meteredFetch } from "./wire-meter.js";
import { recordRpc429Hit } from "./cycle-health.js";
import {
  appendJitoDontFrontAccount,
  JITO_DONTFRONT_PUBKEY,
  MAX_TRANSACTION_COMPUTE_UNITS,
  nextDynamicPriorityFeeRaw,
  resolveComputeUnitLimit,
  resolveDynamicPriorityFeeEstimate,
  resolveTxGuardConfig,
  selectedPriorityFeeInstruction,
  type DynamicPriorityFeeEstimate,
  type PriorityFeeSelection,
} from "./tx-priority.js";
import { OutboundGuardError, applyVersionedTransactionGuards } from "./compiled-tx-guards.js";
import {
  computeSwapOutputAtomic,
  confirmedSwapTokenOutputEffect,
  findWalletKeyIndex,
  signedTransactionSignature,
} from "./swap-output.js";
import {
  blockhashExpiryIsConclusive,
  httpConfirmationVerdict,
  sendAndConfirmWithRebroadcast,
  TxSendRefusedError,
} from "./tx-landing.js";
import {
  buildLandingPorts,
  landingOutcomeToConfirmation,
  landingReadBudgetMs,
  unresolvedOnConfirmFailure,
  type TxLandingRpc,
} from "./tx-landing-ports.js";
import {
  DLMM_PROGRAM_ID,
  POSITION_HEAD_SLICE,
  POSITION_SHARES_SLICE,
  POSITION_TAIL_SLICE,
  computePositionBinTotals,
  decodePositionHead,
  decodePositionMarkSlices,
  decodePositionOwner,
  decodePositionTail,
  positionLbPairFilter,
  positionOwnerFilter,
  positionV2Filter,
} from "./position-layout.js";
import {
  BIN_ARRAY_BINS_OFFSET,
  BIN_SLOT_SIZE,
  LB_PAIR_ACTIVE_SLICE,
  binArrayIndexFor,
  decodeActiveSlice,
  decodeBinSlot,
  deriveBinArrayPda,
  pricePerTokenString,
  slotIndexFor,
  sliceWindowForArray,
  u128PriceToDecimalString,
  type ArraySliceWindow,
  type BinSlot,
} from "./bin-layout.js";
import { getPrismUserConfigDir } from "./paths.js";
import {
  SPL_MINT_DECIMALS_OFFSET,
  SPL_TOKEN_ACCOUNT_HEADER_SLICE,
  decodeMintDecimals,
  decodeSplTokenAccount,
} from "./wallet-account-layout.js";
import type {
  BinData,
  DirectLegAtomics,
  DirectLegAtomicLeg,
  EntryDepositMode,
  EntrySingleSidedSide,
  EntryStrategySpec,
} from "./types.js";
import {
  entrySlippagePercentForBins,
  resolveEntryRangeSupport,
  type EntryRangeSupportInput,
} from "./entry-range-guard.js";
import {
  AUTH_QUOTA_QUARANTINE_MS,
  CircuitBreaker,
  CircuitBreakerOpenError,
  isAmbiguousSendFailure,
  isAuthOrQuotaError,
  isCircuitBreakerFailure,
  isRateLimitError,
  isRpcNetworkError,
  isSendRpcFailoverError,
  RateLimitCooldown,
  retryEffectWithBackoff,
  SendSubmissionEvidence,
} from "./adapter-retry.js";
import { jupiterFetch } from "./jupiter-client.js";
import {
  aggregateConvertedOutput,
  feeLegFailed,
  feeLegSkipped,
  feeLegUnresolved,
} from "./fee-conversion.js";
import { redactRpcText, redactRpcUrl } from "./rpc-url.js";
import { fetchDefillamaCoins, type DefillamaCoinData } from "./defillama-service.js";
import { getDexscreenerTokenPrices } from "./dexscreener-service.js";
import { resolveHeliusEnhancedHost } from "./helius-host.js";
import bs58 from "bs58";
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { getWalletSystemLamportsRequired } from "./live-entry-budget.js";
import { SOL_MINT, USDC_MINT, GAS_RESERVE_LAMPORTS } from "./constants.js";
import { computeRequiredAtomic } from "./entry-prep-service.js";
import type { ClaimedReward } from "./rewards.js";
import { buildMeteoraDiscoveryPageUrl, selectRecurringDiscoveryPage } from "./discovery-policy.js";
import { screenToken2022Mint } from "./token2022-screen.js";
import { verifyRemoteSwapTransaction, verifySimulatedSwapDeltas } from "./swap-tx-verify.js";
import {
  buildCloseAccountBatches,
  decodeReclaimTokenAccount,
  normalizeAtaReclaimBatchSize,
  selectReclaimableAtas,
  totalLamports,
  type ReclaimableAta,
  type WalletTokenAccountForReclaim,
} from "./ata-rent-reclaim.js";
/** Resolve the configured page_size from a discovery URL; null when absent or malformed. */
function safeMeteoraPageSize(baseUrl: string): number | null {
  try {
    const configured = Number(new URL(baseUrl).searchParams.get("page_size") ?? 1000);
    return Number.isSafeInteger(configured) && configured > 0 ? configured : null;
  } catch {
    return null;
  }
}
/** Market-scan discovery axis list for the configured sort/created-axis flags. */
function marketScanUniverseSorts(
  sort: "tvl" | "fee" | undefined,
  includeCreatedAxis: boolean,
): ReadonlyArray<"tvl" | "fee" | "created"> {
  if (sort === "fee") return ["fee"];
  return includeCreatedAxis ? ["tvl", "fee", "created"] : ["tvl", "fee"];
}

/** Effective min-TVL floor for the market-scan universe fetch (0/undefined = off). */
function resolveDiscoveryMinTvl(
  explicitMinTvlUsd: number | undefined,
  configuredMinTvlUsd: number | undefined,
): number | undefined {
  return explicitMinTvlUsd ?? configuredMinTvlUsd;
}

function appendFilterExpression(filter: string, expression: string): string {
  return filter.length > 0 ? `${filter} && ${expression}` : expression;
}

function addMissingFilterCondition(filter: string, present: boolean, expression: string): string {
  return present ? filter : appendFilterExpression(filter, expression);
}

function buildMarketScanFilterBy(existingFilter: string, minTvlUsd?: number): string {
  // Server-side filters: the Data API supports `filter_by=<expr> && <expr>`
  // with numeric operators (min_tvl/hide_low_tvl/fields are ignored; apr_24h
  // returns 400). Push `is_blacklisted=false` and the market gate's TVL floor
  // to the wire; preserve operator filters and never override explicit
  // tvl/blacklist conditions.
  let filter = existingFilter.trim();
  filter = addMissingFilterCondition(
    filter,
    /\bis_blacklisted\s*(?:=|!=)/i.test(filter),
    "is_blacklisted=false",
  );
  if (minTvlUsd !== undefined && Number.isFinite(minTvlUsd) && minTvlUsd > 0) {
    filter = addMissingFilterCondition(
      filter,
      /\btvl\s*(?:>=|>|<=|<|=)/i.test(filter),
      `tvl>=${Math.ceil(minTvlUsd)}`,
    );
  }
  return filter;
}

function marketScanSortBy(sort: "tvl" | "fee" | "created"): string {
  if (sort === "fee") return "fee_tvl_ratio_24h:desc";
  if (sort === "created") return "pool_created_at:desc";
  return "tvl:desc";
}

interface LaunchHotPoolConfigLike {
  readonly launchScanMinTvlUsd?: number;
  readonly launchScanMinVolume1hUsd?: number;
}

const DEFAULT_METEORA_POOLS_URL =
  "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=tvl:desc";

function configuredOperatorFilterBy(configuredPoolsUrl: string | undefined): string {
  if (!configuredPoolsUrl || configuredPoolsUrl === DEFAULT_METEORA_POOLS_URL) return "";
  return readFilterByFromUrl(configuredPoolsUrl);
}

function readFilterByFromUrl(rawUrl: string): string {
  try {
    return (new URL(rawUrl).searchParams.get("filter_by") ?? "").trim();
  } catch {
    return "";
  }
}

function buildLaunchHotPoolsUrl(
  baseUrl: string,
  candidateLimit: number,
  config: LaunchHotPoolConfigLike,
): URL | null {
  try {
    const url = new URL(baseUrl);
    url.searchParams.set("page", "1");
    // candidateLimit is the UNIVERSE to gate, not the logged top-K — the
    // launch gate rejects most candidates (age/TVL/safety), so the radar
    // fetches a wide candidate set and slices top-K after gating.
    url.searchParams.set(
      "page_size",
      String(Math.min(Math.max(Math.floor(candidateLimit), 1), 1000)),
    );
    const minTvl = config.launchScanMinTvlUsd ?? 5_000;
    const minVol1h = config.launchScanMinVolume1hUsd ?? 5_000;
    let filter = (url.searchParams.get("filter_by") ?? "").trim();
    filter = addMissingFilterCondition(
      filter,
      /\bis_blacklisted\s*(?:=|!=)/i.test(filter),
      "is_blacklisted=false",
    );
    if (Number.isFinite(minTvl) && minTvl > 0) {
      filter = addMissingFilterCondition(
        filter,
        /\btvl\s*(?:>=|>|<=|<|=)/i.test(filter),
        `tvl>=${Math.ceil(minTvl)}`,
      );
    }
    if (Number.isFinite(minVol1h) && minVol1h > 0) {
      filter = addMissingFilterCondition(
        filter,
        /\bvolume_1h\s*(?:>=|>|<=|<|=)/i.test(filter),
        `volume_1h>=${Math.ceil(minVol1h)}`,
      );
    }
    if (filter.length > 0) url.searchParams.set("filter_by", filter);
    url.searchParams.set("sort_by", "fee_tvl_ratio_24h:desc");
    return url;
  } catch {
    return null;
  }
}

function buildFallbackFilterUrl(requestUrl: string, fallbackFilterBy: string): string | null {
  try {
    const url = new URL(requestUrl);
    if (!url.searchParams.has("filter_by")) return null;
    if (fallbackFilterBy.length > 0) {
      url.searchParams.set("filter_by", fallbackFilterBy);
    } else {
      url.searchParams.delete("filter_by");
    }
    const fallbackUrl = url.toString();
    return fallbackUrl === requestUrl ? null : fallbackUrl;
  } catch {
    return null;
  }
}

function fetchDiscoveryUrl(targetUrl: string, timeoutMs: number): Effect.Effect<Response, Error> {
  return Effect.tryPromise({
    try: () => fetch(targetUrl, { signal: AbortSignal.timeout(timeoutMs) }),
    // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
    catch: (cause) => cause as Error,
  });
}

/** Fetch a filtered discovery page; on failure retry once with only the
 *  operator's own filter_by (or unfiltered when none was configured). */
function fetchDiscoveryWithFilterFallback(
  requestUrl: string,
  timeoutMs: number,
  label: string,
  fallbackFilterBy: string,
): Effect.Effect<Response, Error> {
  return Effect.gen(function* () {
    let res = yield* fetchDiscoveryUrl(requestUrl, timeoutMs);
    if (!res.ok && res.status !== 429) {
      const fallbackUrl = buildFallbackFilterUrl(requestUrl, fallbackFilterBy);
      if (fallbackUrl !== null) {
        logger.warn(
          fallbackFilterBy.length > 0
            ? `${label}: request failed — retrying with operator filter_by only`
            : `${label}: request failed — retrying without server-side filter_by`,
          { status: res.status },
        );
        res = yield* fetchDiscoveryUrl(fallbackUrl, timeoutMs);
      }
    }
    return res;
  });
}

function buildMarketScanPageUrl(
  baseUrl: string,
  page: number,
  sort: "tvl" | "fee" | "created",
  pageSize: number,
  minTvlUsd?: number,
): string | null {
  try {
    const url = new URL(baseUrl);
    url.searchParams.set("page", String(page));
    url.searchParams.set("page_size", String(Math.min(1000, Math.max(1, Math.floor(pageSize)))));
    url.searchParams.set("sort_by", marketScanSortBy(sort));
    const filter = buildMarketScanFilterBy(url.searchParams.get("filter_by") ?? "", minTvlUsd);
    if (filter.length > 0) url.searchParams.set("filter_by", filter);
    return url.toString();
  } catch {
    return null;
  }
}

import { scoreWashEvidence, type WashEvidence, type WashTradeRow } from "./wash-forensics.js";

const DEFAULT_PUBLIC_KEY = "11111111111111111111111111111111";

/** Associated-token-account rent-exempt reserve paid when creating a missing ATA (0.00203928 SOL). */
export const ATA_RENT_EXEMPT_LAMPORTS = 2_039_280;

/** Settlement landing grace: don't reclaim an ATA mint while its sale may still land. */
export const ATA_RECLAIM_SETTLEMENT_LANDING_GRACE_MS = 120_000;

function parsePublicKeyOrNull(value: string): PublicKey | null {
  if (value.length === 0) return null;
  try {
    return new PublicKey(value);
  } catch {
    return null;
  }
}

function parsePositiveIntegerField(value: JsonValue | undefined): number | undefined {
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

const RPC_RETRY_OPTIONS = {
  maxRetries: 1,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  rateLimitBaseDelayMs: 5_000,
} as const;
const DELTA_SNAPSHOT_RATE_LIMIT_MAX_RETRIES = 3;
const DELTA_SNAPSHOT_RATE_LIMIT_BASE_DELAY_MS = 150;
const DELTA_SNAPSHOT_RATE_LIMIT_MAX_DELAY_MS = 1_000;
const RPC_MIN_INTERVAL_MS = 50;
const RPC_REQUEST_TIMEOUT_MS = 15_000;
const CONFIRMATION_POLL_BACKOFF_MS = [300, 600, 1_200, 1_500] as const;
const CONFIRMATION_TIMEOUT_MS = 60_000;
const CONFIRMATION_BLOCK_HEIGHT_CHECK_EVERY_POLLS = 4;
const MINT_DECIMALS_BATCH_SIZE = 100;

/** BR25a: 72-byte SPL token-account header slice request config. */
// SAFETY: web3's _buildArgs spreads the config object verbatim into the RPC
// params; GetTokenAccountsByOwnerConfig omits dataSlice from its public type
// even though getTokenAccountsByOwner accepts and forwards it at runtime.
const TOKEN_ACCOUNT_HEADER_CONFIG = {
  dataSlice: { ...SPL_TOKEN_ACCOUNT_HEADER_SLICE },
} as Parameters<Connection["getTokenAccountsByOwner"]>[2];
// SAFETY: same web3 config-spread boundary as TOKEN_ACCOUNT_HEADER_CONFIG —
// encoding is forwarded verbatim to JSON-RPC.
const TOKEN_ACCOUNT_BASE64_CONFIG = {
  encoding: "base64",
} as Parameters<Connection["getTokenAccountsByOwner"]>[2];
// Bounded post-mutation fill-proof reads: a proven-bad verdict must repeat
// across every attempt before it fails the mutation (one lagging read must
// never reap a funded position), and an unreadable position fails open.
// Reads are spaced so post-confirm RPC visibility lag clears between attempts.
const FILL_VERIFY_RETRY_DELAYS_MS = [100, 200, 400, 700, 1000] as const;
const FILL_VERIFY_MAX_READS = FILL_VERIFY_RETRY_DELAYS_MS.length + 1;
const MAX_SWAP_QUOTE_AGE_MS = 30_000;
const HARD_MAX_SWAP_SLIPPAGE_BPS = 50;
const HARD_MAX_SWAP_PRICE_IMPACT_BPS = 100;

// Atomic rebalance (SDK rebalancePosition): the position's full on-chain
// liquidity is withdrawn and redeposited into the target range inside a single
// instruction, so the position account — and its identity — is preserved.
const REBALANCE_WITHDRAW_BPS = 10_000;
// Bounds sim→exec drift on the SDK-quoted deposit/withdraw amounts (percent).
const REBALANCE_SLIPPAGE_PERCENT = 10;
// initializeBinArray instructions are small; a conservative chunk keeps the
// init transaction well under the size limit.
const MAX_INIT_BIN_ARRAY_IXS_PER_TX = 8;

interface AtomicRebalancePlan {
  readonly deposits: RebalanceWithDeposit[];
  readonly withdraws: RebalanceWithWithdraw[];
}

/** Map the engine's entry strategy shape to the Meteora SDK StrategyType. */
export function toSdkStrategyType(strategySpec: EntryStrategySpec): StrategyType {
  switch (strategySpec) {
    case "spot":
      return StrategyType.Spot;
    case "curve":
      return StrategyType.Curve;
    case "bidask":
      return StrategyType.BidAsk;
  }
}

/**
 * Build the withdraw-everything + redeposit-into-target-range parameters for
 * `simulateRebalancePosition`/`rebalancePosition`. Deposit amounts come from
 * the position's real on-chain token amounts plus any explicit top-up
 * (auto-compound redeposits just-claimed fees) — never from paper config.
 */
export function buildAtomicRebalancePlan(args: {
  activeBinId: number;
  binStep: number;
  positionData: Pick<
    MeteoraDlmmPositionData,
    "totalXAmount" | "totalYAmount" | "lowerBinId" | "upperBinId"
  >;
  newLowerBinId: number;
  newUpperBinId: number;
  topUp?: { amountXAtomic: bigint; amountYAtomic: bigint };
  /** Deposit distribution for the redeposit. Defaults to Spot (legacy
   *  behavior); callers pass the position's preserved entry shape so a
   *  curve/bidask entry keeps its shape across rebalances/reshapes. */
  strategySpec?: EntryStrategySpec | undefined;
}): AtomicRebalancePlan | null {
  const activeId = new BN(args.activeBinId);
  const minDeltaId = new BN(args.newLowerBinId - args.activeBinId);
  const maxDeltaId = new BN(args.newUpperBinId - args.activeBinId);
  const depositX = new BN(args.positionData.totalXAmount).add(
    new BN((args.topUp?.amountXAtomic ?? 0n).toString()),
  );
  const depositY = new BN(args.positionData.totalYAmount).add(
    new BN((args.topUp?.amountYAtomic ?? 0n).toString()),
  );
  if (depositX.isNeg() || depositY.isNeg() || (depositX.isZero() && depositY.isZero())) {
    return null;
  }
  const strategyParameters = buildLiquidityStrategyParameters(
    depositX,
    depositY,
    minDeltaId,
    maxDeltaId,
    new BN(args.binStep),
    false,
    activeId,
    getLiquidityStrategyParameterBuilder(toSdkStrategyType(args.strategySpec ?? "spot")),
  );
  return {
    deposits: [
      {
        minDeltaId,
        maxDeltaId,
        x0: strategyParameters.x0,
        y0: strategyParameters.y0,
        deltaX: strategyParameters.deltaX,
        deltaY: strategyParameters.deltaY,
        favorXInActiveBin: false,
      },
    ],
    withdraws: [
      {
        minBinId: new BN(args.positionData.lowerBinId),
        maxBinId: new BN(args.positionData.upperBinId),
        bps: new BN(REBALANCE_WITHDRAW_BPS),
      },
    ],
  };
}

function formatTokenAmount(amount: bigint, decimals: number): string {
  return (Number(amount) / 10 ** decimals).toFixed(Math.min(decimals, 6));
}
interface EntryDepositPlan {
  readonly depositXAtomic: bigint;
  readonly depositYAtomic: bigint;
  readonly depositMode: EntryDepositMode;
  readonly singleSidedX?: boolean;
  readonly amountXUsd: number;
  readonly amountYUsd: number;
}

interface EntryDepositInput {
  readonly poolAddress: string;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly positionSizeUsd: number;
  readonly priceX: number;
  readonly priceY: number;
  readonly tokenXDecimals: number;
  readonly tokenYDecimals: number;
  readonly requestedXAmount: bigint;
  readonly requestedYAmount: bigint;
  readonly maxX: bigint;
  readonly maxY: bigint;
  readonly xShort: boolean;
  readonly yShort: boolean;
  readonly shortageX: string;
  readonly shortageY: string;
  readonly forceSingleSided?: EntrySingleSidedSide | undefined;
  /** Configured stablecoin allowlist (major = SOL or in this set). */
  readonly stablecoinMints: ReadonlySet<string>;
}

function failSingleSidedImpossible(
  poolAddress: string,
  heldMint: string,
  heldAvailable: bigint,
  heldDecimals: number,
  fullSizeAtomic: bigint,
  positionSizeUsd: number,
  missingShortage: string,
): Effect.Effect<never, AdapterError> {
  return Effect.fail(
    new AdapterError({
      message: `Single-sided entry impossible for ${heldMint}: available ${formatTokenAmount(heldAvailable, heldDecimals)} is below the full-size requirement ${formatTokenAmount(fullSizeAtomic, heldDecimals)} for a $${positionSizeUsd} single-sided deposit (${missingShortage}). Fund the held token up to the full position size or enable AUTO_SWAP_ENTRY.`,
      poolAddress,
    }),
  );
}

/**
 * AX-X single-sided meme guard (adapter backstop): a BALANCE-DRIVEN
 * single-sided deposit whose held leg is non-major (neither SOL nor an
 * allowlisted stablecoin) concentrates the full position in the volatile
 * token with no quote leg. Entry-prep falls through to auto-swap funding
 * first when it runs; this fail-closed backstop covers prep-skipped
 * entries. The FORCED single-sided shapes are lane-gated (below-market dip
 * bands deposit quote Y; above-market sell bands deposit X).
 */
function failSingleSidedMeme(
  poolAddress: string,
  heldMint: string,
): Effect.Effect<never, AdapterError> {
  return Effect.fail(
    new AdapterError({
      message: `[single-sided-meme] single-sided deposit into non-major token ${heldMint} blocked — fund a two-sided entry (enable AUTO_SWAP_ENTRY) or deposit into the SOL/stable leg`,
      poolAddress,
    }),
  );
}

function resolveForcedSingleSidedX(
  input: EntryDepositInput,
): Effect.Effect<EntryDepositPlan, AdapterError> {
  const fullSizeXAtomic = computeRequiredAtomic(
    input.positionSizeUsd,
    input.priceX,
    input.tokenXDecimals,
  );
  if (fullSizeXAtomic === 0n || fullSizeXAtomic > input.maxX) {
    return Effect.fail(
      new AdapterError({
        message: `Forced single-sided-X entry impossible: available ${formatTokenAmount(input.maxX, input.tokenXDecimals)} is below the full-size requirement ${formatTokenAmount(fullSizeXAtomic, input.tokenXDecimals)} for a $${input.positionSizeUsd} deposit in ${input.tokenX}. Fund the quote leg up to the full position size.`,
        poolAddress: input.poolAddress,
      }),
    );
  }
  return Effect.succeed({
    depositXAtomic: fullSizeXAtomic,
    depositYAtomic: 0n,
    singleSidedX: true,
    depositMode: "single-sided-x",
    amountXUsd: input.positionSizeUsd,
    amountYUsd: 0,
  });
}

function resolveForcedSingleSidedY(
  input: EntryDepositInput,
): Effect.Effect<EntryDepositPlan, AdapterError> {
  const fullSizeYAtomic = computeRequiredAtomic(
    input.positionSizeUsd,
    input.priceY,
    input.tokenYDecimals,
  );
  if (fullSizeYAtomic === 0n || fullSizeYAtomic > input.maxY) {
    return Effect.fail(
      new AdapterError({
        message: `Forced single-sided-Y entry impossible: available ${formatTokenAmount(input.maxY, input.tokenYDecimals)} is below the full-size requirement ${formatTokenAmount(fullSizeYAtomic, input.tokenYDecimals)} for a $${input.positionSizeUsd} deposit in ${input.tokenY}. Fund the quote leg up to the full position size.`,
        poolAddress: input.poolAddress,
      }),
    );
  }
  return Effect.succeed({
    depositXAtomic: 0n,
    depositYAtomic: fullSizeYAtomic,
    singleSidedX: false,
    depositMode: "single-sided-y",
    amountXUsd: 0,
    amountYUsd: input.positionSizeUsd,
  });
}

function resolveHeldLegSingleSided(
  input: EntryDepositInput,
  heldIsX: boolean,
): Effect.Effect<EntryDepositPlan, AdapterError> {
  const heldMint = heldIsX ? input.tokenX : input.tokenY;
  if (!isStableOrSol(heldMint, input.stablecoinMints)) {
    return failSingleSidedMeme(input.poolAddress, heldMint);
  }
  const heldDecimals = heldIsX ? input.tokenXDecimals : input.tokenYDecimals;
  const heldPrice = heldIsX ? input.priceX : input.priceY;
  const heldAvailable = heldIsX ? input.maxX : input.maxY;
  const missingShortage = heldIsX ? input.shortageY : input.shortageX;
  const fullSizeAtomic = computeRequiredAtomic(input.positionSizeUsd, heldPrice, heldDecimals);
  if (fullSizeAtomic === 0n || fullSizeAtomic > heldAvailable) {
    return failSingleSidedImpossible(
      input.poolAddress,
      heldMint,
      heldAvailable,
      heldDecimals,
      fullSizeAtomic,
      input.positionSizeUsd,
      missingShortage,
    );
  }
  if (heldIsX) {
    return Effect.succeed({
      depositXAtomic: fullSizeAtomic,
      depositYAtomic: 0n,
      singleSidedX: true,
      depositMode: "single-sided-x",
      amountXUsd: input.positionSizeUsd,
      amountYUsd: 0,
    });
  }
  return Effect.succeed({
    depositXAtomic: 0n,
    depositYAtomic: fullSizeAtomic,
    singleSidedX: false,
    depositMode: "single-sided-y",
    amountXUsd: 0,
    amountYUsd: input.positionSizeUsd,
  });
}

function resolveEntryDeposit(
  input: EntryDepositInput,
): Effect.Effect<EntryDepositPlan, AdapterError> {
  if (input.forceSingleSided === "x") return resolveForcedSingleSidedX(input);
  if (input.forceSingleSided === "y") return resolveForcedSingleSidedY(input);
  if (input.xShort && input.yShort) {
    return Effect.fail(
      new AdapterError({
        message: `Insufficient token balance: ${input.shortageX}; ${input.shortageY}. Neither pool token can fund the entry — fund one pool token up to the full position size for a single-sided deposit, or enable AUTO_SWAP_ENTRY with a USDC balance.`,
        poolAddress: input.poolAddress,
      }),
    );
  }
  if (input.xShort || input.yShort) return resolveHeldLegSingleSided(input, input.yShort);
  const split = splitTwoSidedEntryLegsUsd(input.positionSizeUsd);
  return Effect.succeed({
    depositXAtomic: input.requestedXAmount,
    depositYAtomic: input.requestedYAmount,
    depositMode: "two-sided",
    amountXUsd: split.xUsd,
    amountYUsd: split.yUsd,
  });
}

/** Convert atomic token amounts to decimal units without Number() precision
 * loss above 2^53: split into whole + fractional bigint parts and compose. */
export function atomicToUnits(amountAtomic: bigint, decimals: number): number {
  const base = 10n ** BigInt(decimals);
  const whole = amountAtomic / base;
  const frac = amountAtomic % base;
  return Number(whole) + Number(frac) / Number(base);
}

/**
 * Issue #205: the SDK's position snapshot can understate the actual
 * withdrawal (observed: a $41.91 all-USDC position closed with the snapshot
 * reporting $24.38 — $17.53 vanished from the ledger and the exit settlement
 * sold only the snapshot amount). The wallet's balance DELTA around the close
 * batch is the on-chain truth. Prefer it per leg; fall back to the SDK
 * snapshot when the delta is genuinely unmeasurable (reads timed out /
 * failed) or negative (a SOL leg whose tx fees ate the credit, or a leg whose
 * balance moved DOWN during the window). An exact-zero delta against a
 * positive SDK snapshot is the stale post-close read signature and falls back
 * to the snapshot (a genuine empty leg has snapshot 0 and still measures as
 * zero). `measured: true` marks a delta-based result — a measured amount may include
 * swept LM rewards (shouldClaimAndClose) that the exit books separately, so
 * the caller can exclude same-mint rewards; the snapshot amount never
 * includes them.
 */
interface WithdrawalMeasure {
  readonly amountAtomic: string;
  readonly measured: boolean;
}

function snapshotIsPositive(snapshotAmount: string): boolean {
  try {
    return BigInt(snapshotAmount) > 0n;
  } catch {
    return false;
  }
}

function measureSolWithdrawalDelta(
  beforeNativeSol: bigint | null,
  afterNativeSol: bigint | null,
  snapshotAmount: string,
): WithdrawalMeasure {
  if (beforeNativeSol === null || afterNativeSol === null) {
    return { amountAtomic: snapshotAmount, measured: false };
  }
  const delta = afterNativeSol - beforeNativeSol;
  if (delta < 0n) return { amountAtomic: snapshotAmount, measured: false };
  // An exact-zero native delta against a material SOL snapshot is the
  // stale-cache signature (the post-close read served the balance cached by
  // the pre-close forced read): a DLMM close unwraps wSOL to native SOL and
  // refunds position rent, so the two reads cannot legitimately be equal
  // when the snapshot leg is nonzero. Fall back to the snapshot instead of
  // booking $0 for the SOL leg (field-verified 2026-12-12: FAUCAT/SOL close
  // booked a −95% phantom loss). A zero snapshot (genuinely empty SOL leg)
  // still measures as a true zero below.
  if (delta === 0n && snapshotIsPositive(snapshotAmount)) {
    return { amountAtomic: snapshotAmount, measured: false };
  }
  return { amountAtomic: delta.toString(), measured: true };
}

function measureSplWithdrawalDelta(
  beforeHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals?: number }
  > | null,
  afterHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals?: number }
  > | null,
  mint: string,
  snapshotAmount: string,
): WithdrawalMeasure {
  if (beforeHeld === null || afterHeld === null) {
    return { amountAtomic: snapshotAmount, measured: false };
  }
  const before = beforeHeld.get(mint)?.amountAtomic ?? 0n;
  const after = afterHeld.get(mint)?.amountAtomic ?? 0n;
  const delta = after - before;
  if (delta < 0n) return { amountAtomic: snapshotAmount, measured: false };
  // Mirror the native-SOL stale-read guard: a DLMM close transfers the
  // withdrawn mint in the same confirmed transaction, so an exact-zero SPL
  // delta against a positive position snapshot means the post-close holdings
  // read returned the pre-close state (field-verified 2026-12-17 SOL/HYPE:
  // 0.197 HYPE omitted from gross withdrawal, booking a phantom −$13 loss and
  // never attributing the token leg for settlement). A genuinely empty leg
  // carries a zero snapshot and still measures as a true zero below.
  if (delta === 0n && snapshotIsPositive(snapshotAmount)) {
    return { amountAtomic: snapshotAmount, measured: false };
  }
  return { amountAtomic: delta.toString(), measured: true };
}

export function measureWithdrawalDelta(input: {
  readonly beforeHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals?: number }
  > | null;
  readonly afterHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals?: number }
  > | null;
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly mint: string;
  readonly snapshotAmount: string;
}): WithdrawalMeasure {
  // Native SOL is measured from the balance delta alone — an SPL holdings
  // read failing must not block a measurable SOL leg.
  if (input.mint === SOL_MINT) {
    return measureSolWithdrawalDelta(
      input.beforeNativeSol,
      input.afterNativeSol,
      input.snapshotAmount,
    );
  }
  return measureSplWithdrawalDelta(
    input.beforeHeld,
    input.afterHeld,
    input.mint,
    input.snapshotAmount,
  );
}

/**
 * Exclude a same-mint swept LM reward from a MEASURED withdrawal delta: the
 * whole-wallet delta includes the reward (shouldClaimAndClose sweeps it into
 * the same ATA), and the exit books it separately via sweptRewards — without
 * this subtraction it would be double-counted. Snapshot-based (unmeasured)
 * amounts never include rewards and are returned unchanged.
 */
export function excludeSameMintRewards(
  measured: { readonly amountAtomic: string; readonly measured: boolean },
  mint: string,
  rewardSlots: ReadonlyArray<{ readonly mint: string | null; readonly amountAtomic: bigint }>,
): string {
  if (!measured.measured) return measured.amountAtomic;
  let result = BigInt(measured.amountAtomic);
  for (const slot of rewardSlots) {
    if (slot.mint === mint) result -= slot.amountAtomic;
  }
  // Preserve an exactly-zero leg (an empty position leg whose measured delta
  // was entirely a same-mint swept reward — the reward books separately, so
  // the leg itself has no value). A NEGATIVE result (reward exceeds the
  // delta: measurement inconsistency) likewise resolves to 0 — returning the
  // reward-inclusive delta would re-introduce the same-mint double count.
  return result >= 0n ? result.toString() : "0";
}
const logger = createLogger("adapter-service");

// Mints already warned about while they remain unpriceable across wallet
// snapshots. A resolved or absent mint is removed so a later unpriced period
// can be surfaced again.
const warnedUnpricedWalletMints = new Set<string>();
let warnedSplEnumerationFailure = false;
// Count of unpriced mints in the most recently completed wallet snapshot (for
// the throughput-throttle alert in program.ts).
let unpricedWalletMintCount = 0;
export function getUnpricedWalletMintCount(): number {
  return unpricedWalletMintCount;
}
function recordUnpricedWalletSnapshot(mints: ReadonlySet<string>): void {
  unpricedWalletMintCount = mints.size;
  for (const warnedMint of warnedUnpricedWalletMints) {
    if (!mints.has(warnedMint)) warnedUnpricedWalletMints.delete(warnedMint);
  }
}
function warnUnpricedWalletMintOnce(
  mint: string,
  opts?: {
    readonly amountAtomic?: bigint;
    readonly decimals?: number;
    readonly attemptedSources?: string | undefined;
  },
): void {
  if (warnedUnpricedWalletMints.has(mint)) return;
  addBoundedSet(warnedUnpricedWalletMints, mint, 1000);
  const amountHuman =
    opts?.amountAtomic !== undefined && opts?.decimals !== undefined
      ? formatTokenAmount(opts.amountAtomic, opts.decimals)
      : "unknown";
  logger.warn(
    "Wallet token has no finite USD valuation — excluded from wallet balance (fail-closed)",
    {
      mint,
      amount: amountHuman,
      attemptedSources: opts?.attemptedSources ?? "unknown",
      amountUsd: "$0.00 (excluded)",
    },
  );
}

interface WalletHolding {
  readonly amountAtomic: bigint;
  readonly decimals: number;
}

function markWalletMintUnpriced(
  mint: string,
  amountAtomic: bigint,
  decimals: number,
  attemptedSources: string | undefined,
  unpricedMints: Set<string>,
): void {
  unpricedMints.add(mint);
  warnUnpricedWalletMintOnce(mint, { amountAtomic, decimals, attemptedSources });
}

function priceWalletSol(
  lamports: number,
  price: number | undefined,
  attemptedSources: string | undefined,
  unpricedMints: Set<string>,
): number | null {
  if (lamports <= 0) return null;
  if (price === undefined || !Number.isFinite(price) || price <= 0) {
    markWalletMintUnpriced(SOL_MINT, BigInt(lamports), 9, attemptedSources, unpricedMints);
    return null;
  }
  const amountUsd = (lamports / 1e9) * price;
  if (Number.isFinite(amountUsd)) return amountUsd;
  markWalletMintUnpriced(SOL_MINT, BigInt(lamports), 9, attemptedSources, unpricedMints);
  return null;
}

function priceWalletHolding(
  mint: string,
  holding: WalletHolding,
  price: number | undefined,
  attemptedSources: string | undefined,
  unpricedMints: Set<string>,
): number | null {
  if (price === undefined || !Number.isFinite(price) || price <= 0) {
    markWalletMintUnpriced(
      mint,
      holding.amountAtomic,
      holding.decimals,
      attemptedSources,
      unpricedMints,
    );
    return null;
  }
  const amountUsd = atomicToUnits(holding.amountAtomic, holding.decimals) * price;
  if (Number.isFinite(amountUsd)) return amountUsd;
  markWalletMintUnpriced(
    mint,
    holding.amountAtomic,
    holding.decimals,
    attemptedSources,
    unpricedMints,
  );
  return null;
}

function addWalletUsd(
  totalUsd: number,
  amountUsd: number | null,
  mint: string,
  amountAtomic: bigint,
  decimals: number,
  attemptedSources: string | undefined,
  unpricedMints: Set<string>,
): number {
  if (amountUsd === null) return totalUsd;
  const nextTotalUsd = totalUsd + amountUsd;
  if (Number.isFinite(nextTotalUsd)) return nextTotalUsd;
  markWalletMintUnpriced(mint, amountAtomic, decimals, attemptedSources, unpricedMints);
  return totalUsd;
}

// ─── Meteora DLMM Data API response shape ────────────────────────────────────
// Mirrors the schema in https://dlmm.datapi.meteora.ag/openapi.json (the file
// at /openapi.json on the host is 404, but the live /pools endpoint and the
// docs at docs.meteora.ag/developer-guides/dlmm/api-reference/ confirm this).
// TimeWindowData is keyed by window string ("30m", "1h", "24h", ...) so we
// use a Record at the type level.

interface MeteoraTimeWindowData {
  readonly "30m": number;
  readonly "1h": number;
  readonly "2h": number;
  readonly "4h": number;
  readonly "12h": number;
  readonly "24h": number;
  readonly [window: string]: number;
}

interface MeteoraTokenMetrics {
  readonly address: string;
  readonly name: string;
  readonly symbol: string;
  readonly decimals: number;
  readonly is_verified: boolean;
  readonly holders: number;
  readonly freeze_authority_disabled: boolean;
  readonly total_supply: number;
  readonly price: number;
  readonly market_cap: number;
}

interface MeteoraPoolConfig {
  readonly bin_step: number;
  readonly base_fee_pct: number;
  readonly max_fee_pct: number;
  readonly protocol_fee_pct: number;
  readonly collect_fee_mode: number;
}

interface MeteoraPool {
  readonly address: string;
  readonly name: string;
  readonly token_x: MeteoraTokenMetrics;
  readonly token_y: MeteoraTokenMetrics;
  readonly reserve_x: string;
  readonly reserve_y: string;
  readonly token_x_amount: number;
  readonly token_y_amount: number;
  readonly created_at: number;
  readonly reward_mint_x: string;
  readonly reward_mint_y: string;
  readonly pool_config: MeteoraPoolConfig;
  readonly dynamic_fee_pct: number;
  readonly tvl: number;
  readonly current_price: number;
  readonly apr: number;
  readonly apy: number;
  readonly has_farm: boolean;
  readonly farm_apr: number;
  readonly farm_apy: number;
  readonly volume: MeteoraTimeWindowData;
  readonly fees: MeteoraTimeWindowData;
  readonly protocol_fees: MeteoraTimeWindowData;
  readonly fee_tvl_ratio: MeteoraTimeWindowData;
  readonly cumulative_metrics: { readonly volume: number; readonly fees: number };
  readonly is_blacklisted: boolean;
  readonly tags: ReadonlyArray<string>;
  readonly launchpad: string | null;
}

interface MeteoraPoolsEnvelope {
  readonly total: number;
  readonly pages: number;
  readonly current_page: number;
  readonly page_size: number;
  readonly data: ReadonlyArray<MeteoraPool>;
}

/**
 * Concrete owner type for JSON-decoded external data (RPC parsers, Data API
 * responses). Decoders at each I/O boundary parse raw values into this
 * contract instead of narrowing `unknown` with ad hoc `typeof` checks.
 */
type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;

interface JsonObject {
  readonly [key: string]: JsonValue;
}

/** Mint → USD price lookup produced by `fetchTokenPrices`. */
type TokenPriceMap = Readonly<Record<string, number>>;

/** Fail-closed empty price map for the all-or-nothing fetch fallback. */
const EMPTY_TOKEN_PRICES: TokenPriceMap = Object.create(null);

/** Known-mint decimals lookup (SOL, USDC, USDT, …). */
type KnownMintDecimals = ReadonlyMap<string, { symbol: string; decimals: number }>;

/** Hardcoded fallback USD prices for a handful of well-known mints. */
type FallbackPriceMap = ReadonlyMap<string, number>;

/** HTTP request headers keyed by header name. */
/** Outbound JSON headers: content type always sent; key/auth legs set conditionally per endpoint. */
type RequestHeaders = {
  "Content-Type": string;
  "x-api-key"?: string;
  Authorization?: string;
};

const OBJECT_TAG = "[object Object]";
const NUMBER_TAG = "[object Number]";
const STRING_TAG = "[object String]";
const BOOLEAN_TAG = "[object Boolean]";

function isObject<T>(v: T): v is T & JsonObject {
  return v !== null && Object.prototype.toString.call(v) === OBJECT_TAG;
}

function trimOldestCacheEntries<Key, Value>(cache: Map<Key, Value>, maxEntries: number): void {
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) return;
    cache.delete(oldest);
  }
}

/** True when the value is a runtime number (JSON-decoded primitives only). */
function isNumberValue(v: JsonValue | undefined): v is number {
  return v !== undefined && Object.prototype.toString.call(v) === NUMBER_TAG;
}

/** True when the value is a runtime string (JSON-decoded primitives only). */
function isStringValue(v: JsonValue | undefined): v is string {
  return v !== undefined && Object.prototype.toString.call(v) === STRING_TAG;
}

function isBooleanValue(v: JsonValue | undefined): v is boolean {
  return v !== undefined && Object.prototype.toString.call(v) === BOOLEAN_TAG;
}
function readApiKey(): string {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(getPrismUserConfigDir(), "credentials.json"), "utf-8"),
    );
    if (!isObject(parsed)) return "";
    const credentials = parsed;
    return isStringValue(credentials.apiKey) ? credentials.apiKey : "";
  } catch {
    return "";
  }
}

/** Decode a JSON value to a number, or undefined when it is not a number. */
function asNumber(v: JsonValue | undefined): number | undefined {
  // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
  return v !== undefined && Object.prototype.toString.call(v) === NUMBER_TAG
    ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      (v as number)
    : undefined;
}

/** Return the value when it is a runtime string, else null. */
/** Transfer-fee rate fields on a Token-2022 extension (number or string form). */
interface TransferFeeRate {
  readonly transferFeeBasisPoints?: number | string;
  readonly maximumFee?: number | string;
}

/** A Token-2022 mint extension entry from the parsed account RPC payload. */
interface MintExtension {
  readonly extension: string;
  readonly state?: TransferFeeRate & {
    readonly newerTransferFee?: TransferFeeRate;
    readonly olderTransferFee?: TransferFeeRate;
  };
}

/**
 * Parsed Token-2022 mint account (`parsed.info` from getParsedAccountInfo).
 * The genuine contract for the RPC payload decoded at the caller's boundary.
 */
export interface ParsedMintInfo {
  readonly mintAuthority?: string | null;
  readonly freezeAuthority?: string | null;
  readonly extensions?: ReadonlyArray<MintExtension>;
}

/** True only when an RPC parser supplied both authority fields explicitly. */
export function hasParsedMintAuthorities(
  parsedInfo: unknown,
): parsedInfo is ParsedMintInfo &
  Required<Pick<ParsedMintInfo, "mintAuthority" | "freezeAuthority">> {
  if (!isObject(parsedInfo)) return false;
  const mintAuthority = parsedInfo["mintAuthority"];
  const freezeAuthority = parsedInfo["freezeAuthority"];
  return (
    Object.hasOwn(parsedInfo, "mintAuthority") &&
    Object.hasOwn(parsedInfo, "freezeAuthority") &&
    (mintAuthority === null || isStringValue(mintAuthority)) &&
    (freezeAuthority === null || isStringValue(freezeAuthority))
  );
}

function finiteUsdOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

/** True when a basis-point rate is a positive runtime number. */
function positiveBasisPoints(v: number | string | undefined): boolean {
  if (v === undefined) return false;
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(v) === NUMBER_TAG && (v as number) > 0;
}

/** True when a max-fee is a positive number or a numeric string. */
function positiveMaxFee(v: number | string | undefined): boolean {
  if (v === undefined) return false;
  if (isNumberValue(v)) return v > 0;
  if (isStringValue(v)) return Number(v) > 0;
  return false;
}

/**
 * Detect the Token-2022 transfer-fee extension on a parsed mint account (the
 * `parsed.info` JSON from getParsedAccountInfo). The spl-token RPC parser
 * lists extensions as `{ extension, state }` entries and nests the fee rates
 * as `newerTransferFee`/`olderTransferFee`, each
 * `{ transferFeeBasisPoints, maximumFee }`; the top level of `state` is also
 * checked for older parsers that flatten the fields. A non-zero basis-point
 * rate OR non-zero max fee means the mint taxes transfers (the Robinhood
 * rule 4 tax screen). Pure and exported for direct testing.
 */
export function parsedMintHasTransferFee(parsedInfo: ParsedMintInfo | null | undefined): boolean {
  const extensions = parsedInfo?.extensions;
  if (!Array.isArray(extensions)) return false;
  for (const ext of extensions) {
    if (ext.extension !== "transferFeeConfig" || !ext.state) continue;
    const candidates: ReadonlyArray<TransferFeeRate | undefined> = [
      ext.state,
      ext.state.newerTransferFee,
      ext.state.olderTransferFee,
    ];
    for (const candidate of candidates) {
      if (!candidate) continue;
      if (positiveBasisPoints(candidate.transferFeeBasisPoints)) return true;
      if (positiveMaxFee(candidate.maximumFee)) return true;
    }
  }
  return false;
}

function isPoolsEnvelope(v: JsonValue): v is MeteoraPoolsEnvelope & JsonObject {
  if (!isObject(v)) return false;
  if (!isNumberValue(v["total"])) return false;
  if (!isNumberValue(v["pages"])) return false;
  if (!isNumberValue(v["current_page"])) return false;
  if (!isNumberValue(v["page_size"])) return false;
  if (!Array.isArray(v["data"])) return false;
  return true;
}
interface ParsedDiscoveryPage {
  readonly pools: ReadonlyArray<DiscoveredPool>;
  readonly pages: number;
}

function isPaginationNumbersValid(
  total: number,
  pages: number,
  currentPage: number,
  responsePageSize: number,
): boolean {
  if (!Number.isSafeInteger(total) || total < 0) return false;
  if (!Number.isSafeInteger(pages) || pages < 0) return false;
  if (!Number.isSafeInteger(currentPage) || currentPage < 1) return false;
  if (!Number.isSafeInteger(responsePageSize) || responsePageSize < 0) return false;
  return true;
}

function isPaginationRangeValid(
  total: number,
  pages: number,
  currentPage: number,
  responsePageSize: number,
  requestedPage: number | null,
  pageSize: number,
): boolean {
  if (total === 0) {
    return (
      requestedPage === null || (currentPage === requestedPage && responsePageSize === pageSize)
    );
  }
  if (pages < 1 || responsePageSize < 1 || currentPage > pages) return false;
  if (requestedPage === null) return true;
  return currentPage === requestedPage && responsePageSize === pageSize;
}

function isDiscoveryPaginationValid(
  total: number,
  pages: number,
  currentPage: number,
  responsePageSize: number,
  requestedPage: number | null,
  pageSize: number,
): boolean {
  if (!isPaginationNumbersValid(total, pages, currentPage, responsePageSize)) return false;
  return isPaginationRangeValid(
    total,
    pages,
    currentPage,
    responsePageSize,
    requestedPage,
    pageSize,
  );
}

function failWhenAllPoolsInvalid(
  dataLength: number,
  validLength: number,
  url: string,
  total: number,
  pages: number,
): Effect.Effect<void, DiscoverPoolsError> {
  if (dataLength === 0 || validLength > 0) return Effect.void;
  logger.warn("Pool discovery: ALL pool objects had invalid shape; treating as a schema error", {
    dropped: dataLength,
    kept: 0,
    total,
    pages,
  });
  return Effect.fail(
    new DiscoverPoolsError({
      message: `Meteora API returned ${dataLength} pool rows but none matched the expected shape. Likely a schema change. Pool discovery disabled for this cycle.`,
      url,
    }),
  );
}

function warnWhenPoolsDropped(
  dataLength: number,
  validLength: number,
  total: number,
  pages: number,
): void {
  if (validLength >= dataLength) return;
  logger.warn("Pool discovery: some pool objects had invalid shape and were dropped", {
    dropped: dataLength - validLength,
    kept: validLength,
    total,
    pages,
  });
}

function parseDiscoveryResponse(
  parsed: JsonValue,
  url: string,
  requestedPage: number | null,
  pageSize: number,
): Effect.Effect<ParsedDiscoveryPage, DiscoverPoolsError> {
  if (!isPoolsEnvelope(parsed)) {
    return Effect.fail(
      new DiscoverPoolsError({
        message: `Meteora API returned non-envelope payload (${describe(parsed)}) from ${url}`,
        url,
      }),
    );
  }
  const { data, total, pages, current_page: currentPage, page_size: responsePageSize } = parsed;
  if (
    !isDiscoveryPaginationValid(
      total,
      pages,
      currentPage,
      responsePageSize,
      requestedPage,
      pageSize,
    )
  ) {
    return Effect.fail(
      new DiscoverPoolsError({
        message: `Meteora API returned malformed pagination metadata from ${url}`,
        url,
      }),
    );
  }
  const valid = data.filter(isValidPoolState);
  return failWhenAllPoolsInvalid(data.length, valid.length, url, total, pages).pipe(
    Effect.andThen(() => {
      warnWhenPoolsDropped(data.length, valid.length, total, pages);
      // Launchpad pools flow through like any other: the market/launch
      // gates + per-pool safety screen (age, holders, verified/freeze,
      // renounced mint, transfer fee) adjudicate them. A blanket launchpad
      // ban blinded automatic capture to the fastest-rotating hot pools.
      return Effect.succeed({
        pools: valid.map(toDiscoveredPool),
        pages,
      });
    }),
  );
}

function hasPoolScalars(v: JsonObject): boolean {
  if (!isStringValue(v["address"])) return false;
  if (!isNumberValue(v["tvl"])) return false;
  if (!isNumberValue(v["apr"])) return false;
  return true;
}
function hasPoolTokenLeg(v: JsonValue | undefined): boolean {
  if (!isObject(v)) return false;
  return isStringValue(v["address"]);
}

function hasPoolTokenLegs(v: JsonObject): boolean {
  if (!hasPoolTokenLeg(v["token_x"])) return false;
  return hasPoolTokenLeg(v["token_y"]);
}

function hasPoolConfig(v: JsonObject): boolean {
  const poolConfig = v["pool_config"];
  if (!isObject(poolConfig)) return false;
  return isNumberValue(poolConfig["bin_step"]);
}

function hasPoolWindowVolume(v: JsonObject): boolean {
  const volume = v["volume"];
  if (!isObject(volume)) return false;
  return isNumberValue(volume["24h"]);
}

function hasPoolWindowFees(v: JsonObject): boolean {
  const fees = v["fees"];
  if (!isObject(fees)) return false;
  return isNumberValue(fees["24h"]);
}

function hasPoolBlacklistFlag(v: JsonObject): boolean {
  return isBooleanValue(v["is_blacklisted"]);
}

function isValidPoolState(v: MeteoraPool): v is MeteoraPool & JsonObject {
  if (!isObject(v)) return false;
  if (!hasPoolScalars(v)) return false;
  if (!hasPoolTokenLegs(v)) return false;
  if (!hasPoolConfig(v)) return false;
  if (!hasPoolWindowVolume(v)) return false;
  if (!hasPoolWindowFees(v)) return false;
  if (!hasPoolBlacklistFlag(v)) return false;
  return true;
}

/**
 * Extract the finite numeric values of a Data API rolling-window object
 * (e.g. `fee_tvl_ratio` / `volume` with 30m/1h/2h/4h/12h/24h labels). Empty
 * when the object is missing or carries no finite windows.
 */
function readWindowMap(raw: JsonValue): Map<string, number> {
  if (!isObject(raw)) return new Map();
  const out = new Map<string, number>();
  for (const window of ["30m", "1h", "2h", "4h", "12h", "24h"] as const) {
    const resolved = asNumber(raw[window]);
    if (resolved !== undefined && Number.isFinite(resolved)) out.set(window, resolved);
  }
  return out;
}

/**
 * Shared row→DiscoveredPool mapper used by both discovery paths (rotating
 * single-page discovery and the market-scan universe refresh). Attaches the
 * Data API's token-safety metadata (verified / freeze-disabled / holders /
 * symbol) so the market gate can pre-filter risky legs before they burn
 * scan cycles; the fields are optional so legacy consumers compile unchanged.
 */
type MutableDiscoveredPool = {
  -readonly [K in keyof DiscoveredPool]: DiscoveredPool[K];
};

function applyPoolCreatedAt(result: MutableDiscoveredPool, createdAt: number): void {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return;
  result.createdAtMs = createdAt > 1_000_000_000_000 ? createdAt : createdAt * 1000;
}

function applyPoolHourlyRadar(
  result: MutableDiscoveredPool,
  volume1h: number | undefined,
  fees1h: number | undefined,
  feeYield1h: number | undefined,
): void {
  // 1h fee-yield radar fields (launch mode): optional so pools where the
  // Data API reports no 1h window (brand-new, zero-activity) stay admitted
  // to the discovery feed and the launch gate rejects them fail-closed.
  if (volume1h !== undefined && Number.isFinite(volume1h)) result.volume1hUsd = volume1h;
  if (fees1h !== undefined && Number.isFinite(fees1h)) result.fees1hUsd = fees1h;
  if (feeYield1h !== undefined && Number.isFinite(feeYield1h)) result.feeYield1hPct = feeYield1h;
}

function applyPoolWindowCurves(
  result: MutableDiscoveredPool,
  feeYieldWindows: ReadonlyMap<string, number>,
  volumeWindows: ReadonlyMap<string, number>,
): void {
  // Rolling-window curves for the radar's multi-timeframe probes: the same
  // payload carries 30m/1h/2h/4h/12h/24h fee-yield and volume windows, so
  // the radar can surface wash patterns (a burst confined to one window)
  // and cross-check hotness without any extra API call.
  if (feeYieldWindows.size > 0) {
    result.feeYieldWindows = Object.fromEntries(feeYieldWindows);
  }
  if (volumeWindows.size > 0) {
    result.volumeWindows = Object.fromEntries(volumeWindows);
  }
}

function applyPoolBaseFee(result: MutableDiscoveredPool, baseFeePct: number): void {
  if (!Number.isFinite(baseFeePct)) return;
  result.baseFeePct = baseFeePct;
}

function applyPoolTokenPrices(
  result: MutableDiscoveredPool,
  tokenXPrice: number,
  tokenYPrice: number,
): void {
  // #325: carry only a positive measured price; 0/garbage stays absent
  // (unknown) so quote-price marks fall back to the legacy valuation.
  if (Number.isFinite(tokenXPrice) && tokenXPrice > 0) result.tokenXPriceUsd = tokenXPrice;
  if (Number.isFinite(tokenYPrice) && tokenYPrice > 0) result.tokenYPriceUsd = tokenYPrice;
}

function applyPoolMarketCaps(
  result: MutableDiscoveredPool,
  tokenXMarketCap: number,
  tokenYMarketCap: number,
): void {
  // Data API reports 0 for unknown mints on some payloads — carry only a
  // positive measured value so the market gate's floor fails open on 0.
  if (Number.isFinite(tokenXMarketCap) && tokenXMarketCap > 0) {
    result.tokenXMarketCapUsd = tokenXMarketCap;
  }
  if (Number.isFinite(tokenYMarketCap) && tokenYMarketCap > 0) {
    result.tokenYMarketCapUsd = tokenYMarketCap;
  }
}

function applyPoolTokenDecimals(
  result: MutableDiscoveredPool,
  tokenXDecimals: number,
  tokenYDecimals: number,
): void {
  if (Number.isInteger(tokenXDecimals) && tokenXDecimals >= 0 && tokenXDecimals <= 255) {
    result.tokenXDecimals = tokenXDecimals;
  }
  if (Number.isInteger(tokenYDecimals) && tokenYDecimals >= 0 && tokenYDecimals <= 255) {
    result.tokenYDecimals = tokenYDecimals;
  }
}

function toDiscoveredPool(p: MeteoraPool): DiscoveredPool {
  const { token_x: tokenX, token_y: tokenY } = p;
  // Rolling-window curves (30m/1h/2h/4h/12h/24h) for the radar's
  // multi-timeframe probes: the list payload carries fee-yield AND volume
  // windows per pool, so wash patterns (a burst confined to one window) and
  // hotness cross-checks surface with no extra API call.
  const feeYieldWindows = readWindowMap(p.fee_tvl_ratio);
  const volumeWindows = readWindowMap(p.volume);
  // Build through a mutable projected type so the optional radar fields can be
  // assigned conditionally, then return it as the readonly public contract.
  const result: MutableDiscoveredPool = {
    address: p.address,
    tvlUsd: p.tvl,
    volume24hUsd: p.volume["24h"],
    fees24hUsd: p.fees["24h"],
    apr: p.apr,
    binStep: p.pool_config.bin_step,
    poolKind: "dlmm",
    spacingBps: p.pool_config.bin_step,
    tokenX: tokenX.address,
    tokenY: tokenY.address,
    tokenXSymbol: tokenX.symbol,
    tokenYSymbol: tokenY.symbol,
    tokenXVerified: tokenX.is_verified,
    tokenYVerified: tokenY.is_verified,
    tokenXFreezeDisabled: tokenX.freeze_authority_disabled,
    tokenYFreezeDisabled: tokenY.freeze_authority_disabled,
    tokenXHolders: tokenX.holders,
    tokenYHolders: tokenY.holders,
    hasFarm: p.has_farm,
    farmAprPct: p.farm_apr,
    dynamicFeePct: p.dynamic_fee_pct,
    isBlacklisted: p.is_blacklisted,
  };
  applyPoolCreatedAt(result, p.created_at);
  applyPoolHourlyRadar(result, p.volume?.["1h"], p.fees?.["1h"], p.fee_tvl_ratio?.["1h"]);
  applyPoolWindowCurves(result, feeYieldWindows, volumeWindows);
  applyPoolBaseFee(result, p.pool_config.base_fee_pct);
  applyPoolMarketCaps(result, tokenX.market_cap, tokenY.market_cap);
  applyPoolTokenPrices(result, tokenX.price, tokenY.price);
  applyPoolTokenDecimals(result, tokenX.decimals, tokenY.decimals);
  return result;
}

function describe(v: JsonValue): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return `array(length=${v.length})`;
  if (isObject(v)) return `object(keys=${Object.keys(v).slice(0, 5).join(",")})`;
  if (Object.prototype.toString.call(v) === STRING_TAG) return "string";
  if (Object.prototype.toString.call(v) === NUMBER_TAG) return "number";
  return "boolean";
}

// ─── Install ID helper (engine-safe mirror of cli/install-id.ts) ───────────

const INSTALL_ID_FILE = path.join(getPrismUserConfigDir(), "install-id");
let cachedInstallId: string | null = null;

function getOrCreateInstallId(): Effect.Effect<string, never> {
  return Effect.gen(function* () {
    if (cachedInstallId) return cachedInstallId;
    const existing = yield* Effect.try({
      try: () => {
        if (!fs.existsSync(INSTALL_ID_FILE)) return null;
        const value = fs.readFileSync(INSTALL_ID_FILE, "utf-8").trim();
        return value.length >= 8 && value.length <= 128 ? value : null;
      },
      // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
      catch: (cause) => cause as Error,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (existing) {
      cachedInstallId = existing;
      return existing;
    }

    const id = randomUUID();
    yield* Effect.try({
      try: () => {
        const dir = path.dirname(INSTALL_ID_FILE);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        fs.writeFileSync(INSTALL_ID_FILE, id, { mode: 0o600 });
        fs.chmodSync(INSTALL_ID_FILE, 0o600);
      },
      // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
      catch: (cause) => cause as Error,
    }).pipe(Effect.catch(() => Effect.void));
    cachedInstallId = id;
    return id;
  });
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
    const info = DLMM.calculateFeeInfo(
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

interface TokenMeta {
  readonly symbol: string;
  readonly decimals: number;
  readonly priceUsd?: number;
  readonly priceFetchedAt?: number;
}

type MutableTokenMeta = { -readonly [K in keyof TokenMeta]: TokenMeta[K] };

interface HeliusAssetResult {
  readonly id?: unknown;
  readonly content?: { readonly metadata?: { readonly symbol?: string } };
  readonly token_info?: {
    readonly decimals?: number;
    readonly price_info?: {
      readonly price_per_token?: number;
      readonly currency?: string;
    };
  };
}

interface HeliusAssetResponse {
  readonly result?: HeliusAssetResult;
  readonly error?: { readonly code?: number; readonly message?: string };
}

interface HeliusAssetBatchResponse {
  readonly result?: JsonValue;
  readonly error?: { readonly code?: number; readonly message?: string };
}

interface ActiveBinMemo {
  readonly binId: number;
  readonly price: string;
  /** Real human price (tokenY per tokenX) — pricePerLamport × 10^(decX - decY). */
  readonly pricePerToken: string;
  readonly fetchedAt: number;
}

interface BinsAroundMemo {
  readonly halfRange: number;
  readonly bins: MeteoraDlmmBinsAround;
  readonly fetchedAt: number;
}

/** Bins-around memo bounds (BR15): the ±20-bin window is reused across scan cycles. */
export const BINS_AROUND_MEMO_MIN_TTL_MS = 60_000;
export const BINS_AROUND_MEMO_MAX_TTL_MS = 180_000;

/**
 * TTL for the bins-around reserve snapshot (BR15). Two scan intervals keep a
 * live window valid for the next cycle (and one grace cycle for scheduler
 * jitter), clamped to [60s, 180s] so slow profiles do not serve stale reserves
 * for minutes and fast profiles do not pay a window read every cycle. The
 * active-bin price memo stays at its short 3s TTL and still refreshes per cycle.
 */
export function resolveBinsAroundMemoTtlMs(scanIntervalMs: number | undefined): number {
  const scan =
    scanIntervalMs !== undefined && Number.isFinite(scanIntervalMs) && scanIntervalMs > 0
      ? scanIntervalMs
      : 600_000;
  return Math.min(BINS_AROUND_MEMO_MAX_TTL_MS, Math.max(BINS_AROUND_MEMO_MIN_TTL_MS, scan * 2));
}

/** True when a Helius price is a finite positive USD/USDC quote. */
function isHeliusPriceValid(
  price: JsonValue | undefined,
  currency: string | undefined,
): price is number {
  if (!isNumberValue(price)) return false;
  if (!Number.isFinite(price) || price <= 0) return false;
  return currency === "USDC" || currency === "USD";
}

function readHeliusPrice(asset: HeliusAssetResponse): number | undefined {
  const priceInfo = asset.result?.token_info?.price_info;
  const price = priceInfo?.price_per_token;
  const currency = priceInfo?.currency?.toUpperCase();
  if (!isHeliusPriceValid(price, currency)) return undefined;
  return price;
}

function resolveHeliusTokenPrice(json: HeliusAssetResponse | null): number | undefined {
  if (json === null) return undefined;
  return readHeliusPrice(json);
}

function attachTokenPrice(meta: MutableTokenMeta, priceUsd: number | undefined): void {
  if (priceUsd === undefined) return;
  meta.priceUsd = priceUsd;
  meta.priceFetchedAt = Date.now();
}

function parseHeliusTokenMeta(mint: string, json: HeliusAssetResponse | null): TokenMeta | null {
  const d = json?.result?.token_info?.decimals;
  if (!isNumberValue(d)) return null;
  const meta: MutableTokenMeta = {
    symbol: json?.result?.content?.metadata?.symbol ?? mint.slice(0, 4),
    decimals: d,
  };
  attachTokenPrice(meta, resolveHeliusTokenPrice(json));
  return meta;
}

/** First candidate carrying a real (non-mint-prefix) symbol, in order. */
export function firstRealSymbolMeta(
  mint: string,
  candidates: ReadonlyArray<TokenMeta | null>,
): TokenMeta | null {
  for (const candidate of candidates) {
    if (candidate !== null && !isMintPrefixSymbol(candidate.symbol, mint)) return candidate;
  }
  return null;
}

/** First non-null candidate's decimals, else the cached fallback. */
export function firstDefinedDecimals(
  candidates: ReadonlyArray<TokenMeta | null>,
  fallback: number | undefined,
): number | undefined {
  for (const candidate of candidates) {
    if (candidate !== null) return candidate.decimals;
  }
  return fallback;
}

/** Mint-prefix fallback meta carrying the first defined candidate price. */
export function fallbackTokenMeta(
  mint: string,
  decimals: number,
  prices: ReadonlyArray<number | undefined>,
): TokenMeta {
  const meta: MutableTokenMeta = { symbol: mint.slice(0, 4), decimals };
  for (const price of prices) {
    if (price !== undefined) {
      attachTokenPrice(meta, price);
      break;
    }
  }
  return meta;
}

/** Active-bin snapshot from a fresh bins-around fetch (short 3s memo only). */
function buildActiveBinMemoFromBins(
  bins: MeteoraDlmmBinsAround,
  memo: ActiveBinMemo | undefined,
): ActiveBinMemo {
  // The bins fetch carries its OWN active-bin snapshot (the SDK reads
  // the active bin internally): align the short active-bin memo with it so
  // binId/price always describe the same point in time. This only feeds the
  // short-TTL active memo; the long-TTL bins-around memo owns the bins.
  const activeBinSnapshot = bins.bins.find((b) => b.binId === bins.activeBin);
  return {
    binId: bins.activeBin,
    price: activeBinSnapshot?.price ?? memo?.price ?? "",
    pricePerToken: activeBinSnapshot?.pricePerToken ?? memo?.pricePerToken ?? "",
    fetchedAt: Date.now(),
  };
}

/** Extract SPL mint decimals from a parsed-account-info RPC response. */
function extractRpcMintDecimals(
  info: { readonly value?: { readonly data?: unknown } | null } | null,
): number | null {
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const parsed = (info?.value?.data as { parsed?: { info?: { decimals?: number } } } | undefined)
    ?.parsed?.info;
  const decimals = parsed?.decimals;
  return isNumberValue(decimals) ? decimals : null;
}

/** Single-mint quote rows in the Jupiter price payload. */
interface JupiterPriceQuote {
  readonly usdPrice?: number;
  readonly price?: number;
}

type JupiterPricePayload = Record<string, JupiterPriceQuote | undefined> & {
  readonly data?: Record<string, { readonly price?: number } | undefined>;
};

/** Single-mint quote rows in the CoinGecko token-price payload. */
interface CoinGeckoPriceQuote {
  readonly usd?: number;
}

type CoinGeckoPricePayload = Record<string, CoinGeckoPriceQuote | undefined>;

/** True when a provider price is usable: defined, finite, and positive. */
function isQuotablePrice(price: number | undefined): price is number {
  return price !== undefined && Number.isFinite(price) && price > 0;
}

/** Jupiter Price v3 silently truncates requests above 50 IDs — chunk to this. */
export const JUPITER_PRICE_MAX_IDS = 50;

function buildJupiterPriceRequest(missing: ReadonlyArray<string>): PriceProviderRequest {
  const ids = encodeURIComponent(missing.join(","));
  const jupiterApiKey = process.env.JUPITER_API_KEY?.trim() ?? "";
  const requestInit: RequestInit = { signal: AbortSignal.timeout(10_000) };
  if (jupiterApiKey) requestInit.headers = { "x-api-key": jupiterApiKey };
  return { url: `https://api.jup.ag/price/v3?ids=${ids}`, requestInit };
}

/** Keyless lite host — same v3 schema; tried when the primary Jupiter host is
 *  429/5xx so a shared rate-limit ban does not blank SOL for the whole cycle. */
function buildJupiterLitePriceRequest(missing: ReadonlyArray<string>): PriceProviderRequest {
  const ids = encodeURIComponent(missing.join(","));
  return {
    url: `https://lite-api.jup.ag/price/v3?ids=${ids}`,
    requestInit: { signal: AbortSignal.timeout(10_000) },
  };
}

function parseJupiterMintPrice(json: JupiterPricePayload, mint: string): number | undefined {
  const direct = json[mint]?.usdPrice;
  if (isNumberValue(direct)) return direct;
  const nested = json.data?.[mint]?.price;
  if (isNumberValue(nested)) return nested;
  return undefined;
}

/** Known-liquid majors priced via CoinGecko `/simple/price` (by coin id), not the
 * token-contract endpoint. Used when Jupiter is rate-limited and the mint-based
 * CoinGecko/Helius crawl also misses — without this, a Jupiter 429 + 10-minute
 * negative cache zeroes the whole wallet (native SOL unpriced → equity $0 →
 * no ENTERs). Still a LIVE quote, never a hardcoded fallback.
 * Open contract: any mint may index it (absent → undefined at the use site).
 */
export const MAJOR_SPOT_COINGECKO_IDS = {
  [SOL_MINT]: "solana",
  [USDC_MINT]: "usd-coin",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "tether",
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo": "paypal-usd",
} satisfies Readonly<Record<string, string>>;

/** Open lookup over the closed literal map: any mint may ask; only the four
 *  known majors answer — everything else (including prototype names) → undefined. */
function majorSpotCoinGeckoId(mint: string): string | undefined {
  if (!Object.hasOwn(MAJOR_SPOT_COINGECKO_IDS, mint)) return undefined;
  // SAFETY: the hasOwn guard above proves `mint` is one of the map's own
  // literal keys — exactly the keyof union; no prototype key can pass it.
  return MAJOR_SPOT_COINGECKO_IDS[mint as keyof typeof MAJOR_SPOT_COINGECKO_IDS];
}

/** Miss-cache TTL for majors: short so a transient Jupiter 429 cannot latch
 *  SOL at $0 for the full 10-minute exotic TTL. */
export const MAJOR_PRICE_MISS_CACHE_TTL_MS = 30_000;

export function priceMissTtlForMint(mint: string, exoticTtlMs: number): number {
  return mint in MAJOR_SPOT_COINGECKO_IDS ? MAJOR_PRICE_MISS_CACHE_TTL_MS : exoticTtlMs;
}

export function buildMajorSpotPriceRequest(
  mints: ReadonlyArray<string>,
  apiKey: string,
): PriceProviderRequest | null {
  const ids = [
    ...new Set(
      mints
        .map(majorSpotCoinGeckoId)
        .filter((id): id is string => id !== undefined && id.length > 0),
    ),
  ];
  if (ids.length === 0) return null;
  const requestInit: RequestInit = { signal: AbortSignal.timeout(10_000) };
  if (apiKey) requestInit.headers = { "x-cg-pro-api-key": apiKey };
  const baseUrl = apiKey ? "https://pro-api.coingecko.com" : "https://api.coingecko.com";
  return {
    url: `${baseUrl}/api/v3/simple/price?ids=${encodeURIComponent(ids.join(","))}&vs_currencies=usd`,
    requestInit,
  };
}

type CoinGeckoSimplePricePayload = Record<string, { readonly usd?: number } | undefined>;

export function parseMajorSpotPrices(
  json: CoinGeckoSimplePricePayload,
  mints: ReadonlyArray<string>,
) {
  const result: Record<string, number> = {};
  for (const mint of mints) {
    const coinId = majorSpotCoinGeckoId(mint);
    if (coinId === undefined) continue;
    const price = json[coinId]?.usd;
    if (!isQuotablePrice(price)) continue;
    result[mint] = price;
  }
  return result;
}

function buildCoinGeckoBatchRequest(
  batch: ReadonlyArray<string>,
  apiKey: string,
): PriceProviderRequest {
  const ids = encodeURIComponent(batch.join(","));
  const requestInit: RequestInit = { signal: AbortSignal.timeout(10_000) };
  if (apiKey) requestInit.headers = { "x-cg-pro-api-key": apiKey };
  const baseUrl = apiKey ? "https://pro-api.coingecko.com" : "https://api.coingecko.com";
  return {
    url: `${baseUrl}/api/v3/simple/token_price/solana?contract_addresses=${ids}&vs_currencies=usd`,
    requestInit,
  };
}

function applyCoinGeckoBatchPrices(
  result: Record<string, number>,
  json: CoinGeckoPricePayload,
  batch: ReadonlyArray<string>,
  cachePrice: (mint: string, price: number) => void,
): void {
  for (const mint of batch) {
    const price = json[mint]?.usd;
    if (!isNumberValue(price) || !isQuotablePrice(price)) continue;
    result[mint] = price;
    cachePrice(mint, price);
  }
}

function bookNegativeCachePrice(
  mint: string,
  prices: Record<string, number>,
  useFallback: boolean,
  fallbackPrice: number | undefined,
  provenanceOut: Map<string, string> | undefined,
): void {
  prices[mint] = useFallback ? (fallbackPrice ?? 0) : 0;
  if (provenanceOut === undefined || useFallback || prices[mint] !== 0) return;
  provenanceOut.set(mint, "negative-cache");
}

export function resolveMetadataPriceLayer(
  mint: string,
  metaEntry: CacheEntry | undefined,
  prices: Record<string, number>,
  tokenMetaCache: Map<string, CacheEntry>,
  cachePrice: (mint: string, price: number, fetchedAt?: number) => void,
  priceCacheTtlMs: number,
): boolean {
  const metadataPrice = metaEntry?.meta.priceUsd;
  if (!isQuotablePrice(metadataPrice)) return false;
  const metadataFetchedAt = metaEntry?.meta.priceFetchedAt;
  if (metadataFetchedAt !== undefined && Date.now() - metadataFetchedAt > priceCacheTtlMs) {
    tokenMetaCache.delete(mint);
    return false;
  }
  // Keep the original observation timestamp through the promotion so the
  // wallet last-known-price grace window measures from when the price was
  // actually observed, not when it was promoted from metadata (which could
  // otherwise extend the 1h grace by up to the metadata TTL).
  cachePrice(mint, metadataPrice, metadataFetchedAt ?? Date.now());
  prices[mint] = metadataPrice;
  return true;
}

function resolveNegativeCacheLayer(
  mint: string,
  prices: Record<string, number>,
  useFallback: boolean,
  fallbackPrices: FallbackPriceMap,
  provenanceOut: Map<string, string> | undefined,
  negativePriceCache: Map<string, number>,
  missTtlMs: number,
): boolean {
  const missFetchedAt = negativePriceCache.get(mint);
  if (missFetchedAt === undefined) return false;
  if (Date.now() - missFetchedAt >= missTtlMs) {
    negativePriceCache.delete(mint);
    return false;
  }
  bookNegativeCachePrice(mint, prices, useFallback, fallbackPrices.get(mint), provenanceOut);
  return true;
}

interface HoldingRow {
  readonly mint: string;
  readonly amountAtomic: bigint;
  readonly decimals: number;
}

/** BR17: local decode/validation failure that may degrade to parsed accounts. */
class WalletHoldingsDecodeError extends Error {
  override readonly name = "WalletHoldingsDecodeError";
}

interface PriceProviderRequest {
  readonly url: string;
  readonly requestInit: RequestInit;
}

interface EntryMaxBalances {
  readonly maxX: bigint;
  readonly maxY: bigint;
}

interface ParsedTokenAccountData {
  readonly program: string;
  readonly parsed: unknown;
  readonly space: number;
}

function parseHoldingAmount(tokenAmount: JsonValue | undefined): Omit<HoldingRow, "mint"> | null {
  if (!isObject(tokenAmount)) return null;
  const amountRaw = tokenAmount["amount"];
  const decimals = tokenAmount["decimals"];
  if (!isStringValue(amountRaw) || !isNumberValue(decimals)) return null;
  if (!/^\d+$/.test(amountRaw)) return null;
  const amountAtomic = BigInt(amountRaw);
  if (amountAtomic <= 0n) return null; // skip empty / rent-only ATAs
  return { amountAtomic, decimals };
}

function parseHoldingRow(data: ParsedTokenAccountData): HoldingRow | null {
  const parsed = data.parsed;
  if (!isObject(parsed)) return null;
  const info = parsed["info"];
  if (!isObject(info)) return null;
  const mint = info["mint"];
  if (!isStringValue(mint)) return null;
  const amounts = parseHoldingAmount(info["tokenAmount"]);
  if (amounts === null) return null;
  return { mint, amountAtomic: amounts.amountAtomic, decimals: amounts.decimals };
}

function accumulateHoldingRow(
  held: Map<string, { amountAtomic: bigint; decimals: number }>,
  row: HoldingRow,
): void {
  const existing = held.get(row.mint);
  if (existing) {
    existing.amountAtomic += row.amountAtomic;
    return;
  }
  held.set(row.mint, { amountAtomic: row.amountAtomic, decimals: row.decimals });
}

function parseWashRow(tx: JsonValue): WashTradeRow | null {
  if (!isObject(tx)) return null;
  // Only successful METEORA instructions count as volume: failed
  // txs (err set) and system transfers are not swap activity, and a
  // single active LP's maintenance txs must not satisfy the
  // concentration thresholds. DLMM swaps and LP ops are both
  // type UNKNOWN — the residual noise is bounded by the
  // extreme-tail thresholds.
  if (tx["err"] != null) return null;
  if (tx["type"] === "TRANSFER") return null;
  if (tx["source"] !== "METEORA") return null;
  const payer = tx["feePayer"];
  const timestamp = tx["timestamp"];
  const fee = tx["fee"];
  if (!isStringValue(payer) || !isNumberValue(timestamp) || !isNumberValue(fee)) return null;
  return { payer, timestamp, feeLamports: fee };
}

function collectWashRows(parsed: ReadonlyArray<JsonValue>): WashTradeRow[] {
  const rows: WashTradeRow[] = [];
  for (const tx of parsed) {
    const row = parseWashRow(tx);
    if (row !== null) rows.push(row);
  }
  return rows;
}

/** Cap a SOL leg at the spendable balance (anything at/below the gas reserve is unfundable). */
function capSolLegForGas(
  balance: bigint,
  isSolLeg: boolean,
  nativeSolBalance: bigint | undefined,
): bigint {
  if (!isSolLeg) return balance;
  if (nativeSolBalance !== undefined && nativeSolBalance > GAS_RESERVE_LAMPORTS) {
    return nativeSolBalance - GAS_RESERVE_LAMPORTS;
  }
  return 0n;
}

function resolveEntryMaxBalances(
  balanceX: bigint,
  balanceY: bigint,
  nativeSolBalance: bigint | undefined,
  tokenX: string,
  tokenY: string,
  forceSingleSided?: EntrySingleSidedSide,
): EntryMaxBalances {
  const maxX = capSolLegForGas(balanceX, tokenX === SOL_MINT, nativeSolBalance);
  const maxY = capSolLegForGas(balanceY, tokenY === SOL_MINT, nativeSolBalance);
  if (forceSingleSided === "x") return { maxX, maxY: 0n };
  if (forceSingleSided === "y") return { maxX: 0n, maxY };
  return { maxX, maxY };
}

function requireNonZeroEntryLegs(
  requestedXAmount: bigint,
  requestedYAmount: bigint,
  forceSingleSided: EntrySingleSidedSide | undefined,
  poolAddress: string,
): Effect.Effect<void, AdapterError> {
  if (forceSingleSided !== undefined || (requestedXAmount !== 0n && requestedYAmount !== 0n)) {
    return Effect.void;
  }
  return Effect.fail(
    new AdapterError({
      message: "Cannot enter a position with a zero-sized token leg",
      poolAddress,
    }),
  );
}

/** Validate the optional forced single-sided leg from `enterPosition` options. */
function forcedSideFromEntryOptions(options?: {
  readonly forceSingleSided?: EntrySingleSidedSide;
}): EntrySingleSidedSide | undefined {
  return options?.forceSingleSided === "x" || options?.forceSingleSided === "y"
    ? options.forceSingleSided
    : undefined;
}

interface RequestedEntryLegAmounts {
  readonly requestedXAmount: bigint;
  readonly requestedYAmount: bigint;
}

/** Half-size requested amounts for two-sided entries; unused leg is zero when forced. */
function requestedEntryLegAmounts(input: {
  readonly forceSingleSided: EntrySingleSidedSide | undefined;
  readonly positionSizeUsd: number;
  readonly priceX: number;
  readonly priceY: number;
  readonly tokenXDecimals: number;
  readonly tokenYDecimals: number;
}): RequestedEntryLegAmounts {
  const split = splitTwoSidedEntryLegsUsd(input.positionSizeUsd);
  return {
    requestedXAmount:
      input.forceSingleSided === "y"
        ? 0n
        : computeRequiredAtomic(split.xUsd, input.priceX, input.tokenXDecimals),
    requestedYAmount:
      input.forceSingleSided === "x"
        ? 0n
        : computeRequiredAtomic(split.yUsd, input.priceY, input.tokenYDecimals),
  };
}

/**
 * Require a composable range/active-bin/deposit shape and return the SDK
 * slippage percent that enforces the derived active-bin tolerance.
 */
function requireEntryRangeSlippage(
  input: EntryRangeSupportInput & { readonly poolAddress: string; readonly binStep: number },
): Effect.Effect<number, AdapterError> {
  const support = resolveEntryRangeSupport(input);
  if (!support.ok) {
    return Effect.fail(
      new AdapterError({
        message: `[entry-range-guard] ${support.reason} — refusing to broadcast a zero-fill deposit for pool ${input.poolAddress}`,
        poolAddress: input.poolAddress,
      }),
    );
  }
  return Effect.succeed(
    entrySlippagePercentForBins(support.maxActiveBinSlippageBins, input.binStep),
  );
}

/**
 * Final quantified-amount guard at the `addLiquidityByStrategy` site: the
 * resolved deposit (after funding classification) must carry value on at
 * least one leg before broadcast. Field evidence: 14 on-chain positions
 * deposited 0 on BOTH legs — empty accounts that pay rent to create and can
 * only ever be reaped. Single-sided deposits legitimately zero ONE leg;
 * both-zero never does. Defense-in-depth behind the per-path zero checks in
 * `resolveEntryDeposit` (which key on the REQUESTED amounts, not the final
 * resolved deposit handed to the SDK).
 */
export function requirePositiveDepositAmounts(
  depositXAtomic: bigint,
  depositYAtomic: bigint,
  poolAddress: string,
): Effect.Effect<void, AdapterError> {
  if (depositXAtomic > 0n || depositYAtomic > 0n) return Effect.void;
  return Effect.fail(
    new AdapterError({
      message:
        "Refusing to broadcast a zero-liquidity entry: resolved deposit amounts are 0 on both legs",
      poolAddress,
    }),
  );
}

export interface FilledAmounts {
  readonly amountXAtomic: bigint;
  readonly amountYAtomic: bigint;
}

export type FillVerdict = "filled" | "zero-fill" | "top-up-missing" | "unverified";

/**
 * Classify a freshly read post-mutation position against what was requested.
 * Field incident (CGYimoYQUVTpcQ8bpsag2nyHdUHEJnxvr2XDtyRb5SBN): a prep swap
 * funded the wallet but the SDK deposit landed 0/0 on-chain while the ledger
 * booked the requested basis — a phantom position. A both-legs-zero read
 * against a positive request is therefore proven only across the caller's
 * bounded retries, then reaped and failed. A `topUp` that left both legs
 * exactly at their pre-rebalance amounts likewise never landed and must not
 * be booked as new basis. `null` (unreadable) is unverified: fail open.
 */
function amountsEqual(a: FilledAmounts, b: FilledAmounts): boolean {
  return a.amountXAtomic === b.amountXAtomic && a.amountYAtomic === b.amountYAtomic;
}

function hasPositiveLeg(amounts: FilledAmounts | undefined): boolean {
  return amounts !== undefined && (amounts.amountXAtomic > 0n || amounts.amountYAtomic > 0n);
}

export function classifyFilledAmounts(args: {
  readonly actual: FilledAmounts | null;
  readonly preAmounts?: FilledAmounts | undefined;
  readonly topUp?: FilledAmounts | undefined;
}): FillVerdict {
  if (args.actual === null) return "unverified";
  if (!hasPositiveLeg(args.actual)) return "zero-fill";
  if (
    hasPositiveLeg(args.topUp) &&
    args.preAmounts !== undefined &&
    amountsEqual(args.actual, args.preAmounts)
  ) {
    return "top-up-missing";
  }
  return "filled";
}

function isEmptyExitPosition(positionData: MeteoraDlmmPositionData): boolean {
  return (
    positionData.totalXAmountExcludeTransferFee.isZero() &&
    positionData.totalYAmountExcludeTransferFee.isZero()
  );
}

function rewardMintOrNull(mint: PublicKey | undefined): string | null {
  const base58 = mint?.toBase58();
  if (base58 === undefined || base58 === DEFAULT_PUBLIC_KEY) return null;
  return base58;
}
interface ExitRewardSlot {
  readonly mint: string | null;
  readonly amountAtomic: MeteoraDlmmPositionData["rewardOneExcludeTransferFee"];
}

function buildExitRewardSlots(
  rewardInfos: MeteoraDlmmClient["lbPair"]["rewardInfos"],
  rewardOneAtomic: MeteoraDlmmPositionData["rewardOneExcludeTransferFee"],
  rewardTwoAtomic: MeteoraDlmmPositionData["rewardTwoExcludeTransferFee"],
): ExitRewardSlot[] {
  const rewardSlots = [
    { mint: rewardMintOrNull(rewardInfos[0]?.mint), amountAtomic: rewardOneAtomic },
    { mint: rewardMintOrNull(rewardInfos[1]?.mint), amountAtomic: rewardTwoAtomic },
  ].filter((s) => s.amountAtomic > 0n);
  return rewardSlots;
}

interface SettledWithdrawals {
  readonly withdrawnXAtomic: string;
  readonly withdrawnYAtomic: string;
  readonly withdrawnXMeasured: boolean;
  readonly withdrawnYMeasured: boolean;
}

interface PricedExitLegs {
  readonly withdrawnUsd: number | null;
  readonly pendingFeeUsd: number | null;
}

function settleMeasuredWithdrawals(
  beforeHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals: number }
  > | null,
  beforeNativeSol: bigint | null,
  afterHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals: number }
  > | null,
  afterNativeSol: bigint | null,
  tokenXMint: string,
  tokenYMint: string,
  snapshotXAtomic: string,
  snapshotYAtomic: string,
  rewardSlots: ReadonlyArray<ExitRewardSlot>,
  positionPubkeyStr: string,
): SettledWithdrawals {
  const measuredX = measureWithdrawalDelta({
    beforeHeld,
    afterHeld,
    beforeNativeSol,
    afterNativeSol,
    mint: tokenXMint,
    snapshotAmount: snapshotXAtomic,
  });
  const measuredY = measureWithdrawalDelta({
    beforeHeld,
    afterHeld,
    beforeNativeSol,
    afterNativeSol,
    mint: tokenYMint,
    snapshotAmount: snapshotYAtomic,
  });
  const withdrawnXAtomic = excludeSameMintRewards(measuredX, tokenXMint, rewardSlots);
  const withdrawnYAtomic = excludeSameMintRewards(measuredY, tokenYMint, rewardSlots);
  if (!measuredX.measured || !measuredY.measured) {
    // The measured flag distinguishes on-chain-delta withdrawals from
    // the known-understating SDK snapshot in the audit trail — a
    // silent fallback would defeat the point of #205. Exits are rare,
    // so an unbounded warn per exit is fine.
    logger.warn(
      `[exit] withdrawal delta unmeasured for ${positionPubkeyStr} — booking SDK snapshot amounts (X: ${measuredX.measured ? "measured" : "snapshot"}, Y: ${measuredY.measured ? "measured" : "snapshot"})`,
    );
  }
  return {
    withdrawnXAtomic,
    withdrawnYAtomic,
    withdrawnXMeasured: measuredX.measured,
    withdrawnYMeasured: measuredY.measured,
  };
}

interface EntryOverheadInput {
  readonly beforeHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals: number }
  > | null;
  readonly afterHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals: number }
  > | null;
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly priceX: number | undefined;
  readonly priceY: number | undefined;
  /** SOL/USD. Rent + tx fees are always charged in SOL, even on a non-SOL pool. */
  readonly solPriceUsd?: number | undefined;
  /** Actually deposited amounts (confirmed position), not the request. */
  readonly depositXAtomic: string;
  readonly depositYAtomic: string;
}

/** Parse a non-negative atomic decimal string; undefined/empty = 0, malformed = null. */
function parseAtomicOrZero(value: string | undefined): bigint | null {
  if (value === undefined) return 0n;
  const trimmed = value.trim();
  if (trimmed === "") return 0n;
  try {
    const amount = BigInt(trimmed);
    return amount >= 0n ? amount : null;
  } catch {
    return null;
  }
}

/** Cash spent on one entry leg, in token units. Null when unmeasurable. */
/** A usable positive price, or null (0 / negative / NaN are unresolved). */
function usablePrice(price: number | null | undefined): number | null {
  return price != null && Number.isFinite(price) && price > 0 ? price : null;
}

/** Native-SOL spend in whole SOL: the before/after balance gap. */
function solSpendUnits(input: EntryOverheadInput): number | null {
  if (input.beforeNativeSol === null || input.afterNativeSol === null) return null;
  return Number(input.beforeNativeSol - input.afterNativeSol) / 1e9;
}

/** SPL spend in whole tokens, capped at 3x the deposit. */
function splSpendUnits(
  input: EntryOverheadInput,
  mint: string,
  decimals: number,
  depositAtomic: string,
): number | null {
  const parsedDeposit = parseAtomicOrZero(depositAtomic);
  if (parsedDeposit === null) return null;
  if (input.beforeHeld === null || input.afterHeld === null) return null;
  const before = input.beforeHeld.get(mint)?.amountAtomic ?? 0n;
  const after = input.afterHeld.get(mint)?.amountAtomic ?? 0n;
  const spent = before - after;
  if (spent <= 0n) {
    // A used leg must show a positive debit; zero/negative against a positive
    // deposit means the delta snapshot failed (stale cache) -> unmeasurable,
    // NEVER a fabricated 0 spend. An UNUSED leg (deposit 0) is handled before
    // this function by legSpendUnits.
    return parsedDeposit > 0n ? null : 0;
  }
  // Trust the measured delta but never more than a sane multiple of the
  // requested deposit; a mis-decoded mint would otherwise book the treasury.
  const deposited = Number(atomicToUnits(parsedDeposit, decimals));
  return cappedSpend(Number(atomicToUnits(spent, decimals)), deposited);
}

/** Measured spend, capped at 3x the deposit (guards a mis-decoded mint). */
function cappedSpend(measured: number, deposited: number): number | null {
  if (!Number.isFinite(measured)) return null;
  return deposited > 0 ? Math.min(measured, deposited * 3) : measured;
}

function legSpendUnits(
  input: EntryOverheadInput,
  mint: string,
  decimals: number,
  depositAtomic: string,
): number | null {
  if (mint === SOL_MINT) {
    const units = solSpendUnits(input);
    if (units === null) return null;
    const parsedDeposit = parseAtomicOrZero(depositAtomic);
    if (parsedDeposit === null) return null;
    // A used SOL leg must show a positive native debit; zero/negative against
    // a positive SOL deposit is a failed/stale delta snapshot -> NULL.
    if (parsedDeposit > 0n && units <= 0) return null;
    return units;
  }
  // An unused SPL leg (deposit 0) cannot spend that mint — no wallet
  // holdings snapshot is needed to price its 0 spend. Field incident
  // 2026-12-15: single-sided-Y (SOL) entries booked a NULL entry overhead
  // because the held-mint snapshot failed, nulling realized PnL later.
  if (depositAtomicNormalizesToZero(depositAtomic)) return 0;
  return splSpendUnits(input, mint, decimals, depositAtomic);
}

function depositAtomicNormalizesToZero(depositAtomic: string): boolean {
  const trimmed = depositAtomic.trim();
  if (trimmed === "" || trimmed === "0") return true;
  try {
    return BigInt(trimmed) === 0n;
  } catch {
    return false;
  }
}

/** USD price for one leg: the SOL leg always uses the resolved SOL price. */
function legPrice(input: EntryOverheadInput, mint: string): number | null {
  const direct = mint === input.tokenXMint ? input.priceX : input.priceY;
  if (mint === SOL_MINT) {
    // Never fall back to the OTHER leg's price: a SOL leg priced with a token's
    // price would multiply rent by the wrong asset.
    return usablePrice(input.solPriceUsd) ?? usablePrice(direct);
  }
  return usablePrice(direct);
}

/** USD value of one deposit leg; a zero leg needs no price, a priced leg requires one. */
function depositLegUsd(
  decimals: number,
  depositAtomic: string,
  price: number | null | undefined,
): number | null {
  const parsed = parseAtomicOrZero(depositAtomic);
  if (parsed === null) return null;
  if (parsed === 0n) return 0;
  const usable = usablePrice(price);
  if (usable === null) return null;
  const usd = Number(atomicToUnits(parsed, decimals)) * usable;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/** The deposit's own USD value at the entry prices; null when a used leg is unpriced. */
function entryDepositUsd(input: EntryOverheadInput): number | null {
  const xUsd = depositLegUsd(
    input.decimalsX,
    input.depositXAtomic,
    legPrice(input, input.tokenXMint),
  );
  const yUsd = depositLegUsd(
    input.decimalsY,
    input.depositYAtomic,
    legPrice(input, input.tokenYMint),
  );
  if (xUsd === null || yUsd === null) return null;
  const total = xUsd + yUsd;
  return Number.isFinite(total) ? total : null;
}

/**
 * Native-SOL overhead for a pool with NO SOL leg: position/bin-array/ATA rent
 * and the entry transaction fee are always paid in SOL, so the token legs'
 * SPL deltas alone equal the deposit and would otherwise resolve to a zero
 * gap (NULL overhead on every non-SOL pool entry). Pools with a SOL leg
 * already include this spend inside that leg's native-SOL delta.
 */
function nativeSolOverheadUsd(input: EntryOverheadInput): number | null {
  if (input.tokenXMint === SOL_MINT || input.tokenYMint === SOL_MINT) return 0;
  const units = solSpendUnits(input);
  if (units === null || !Number.isFinite(units)) return null;
  // A funded entry always pays rent + tx fee in SOL; zero/negative spend on a
  // non-SOL pool means the native snapshot failed -> unmeasurable, never 0.
  if (units <= 0) return null;
  return legUsd(units, usablePrice(input.solPriceUsd));
}

/**
 * Cash spent at entry BEYOND the deposit: position/bin-array/ATA rent, the
 * entry transaction fee, and wSOL wrap rent. Measured from the same wallet
 * delta the exit uses, so the two sides of realized PnL are symmetric and
 * refunded rent can never be booked as trading profit.
 *
 * A leg with no measurable spend (the unused side of a forced single-sided
 * entry) does NOT need a price: requiring one was how the forced-X lane lost
 * its overhead entirely and kept booking rent as profit. On a non-SOL pool
 * the native SOL delta (rent + fee) is added as its own overhead component —
 * those costs are paid in SOL even though neither pool leg is SOL. The SOL
 * leg always prices from `solPriceUsd`.
 *
 * Returns null when unmeasurable (missing snapshot, a used leg with no price,
 * non-finite arithmetic) — the caller records "unknown" rather than a
 * fabricated 0. A non-positive gap on a POSITIVE deposit is also null, never
 * a clamped 0: a funded entry always pays rent + tx fee, so spent ≤ deposit
 * means the delta snapshot failed (stale cache, unpriced SOL leg) — booking
 * 0 there re-opens exactly the rent-as-profit hole this measurement exists
 * to close (live-verified 2026-12-09: entries recorded 0.0 while the exit
 * refunded ~$2.96 of rent into realized).
 */
export function computeEntryOverheadUsd(input: EntryOverheadInput): number | null {
  const spentX = legSpendUnits(input, input.tokenXMint, input.decimalsX, input.depositXAtomic);
  const spentY = legSpendUnits(input, input.tokenYMint, input.decimalsY, input.depositYAtomic);
  const usdX = legUsd(spentX, legPrice(input, input.tokenXMint));
  const usdY = legUsd(spentY, legPrice(input, input.tokenYMint));
  const nativeUsd = nativeSolOverheadUsd(input);
  const depositUsd = entryDepositUsd(input);
  if (usdX === null || usdY === null || nativeUsd === null || depositUsd === null) return null;
  const spentUsd = usdX + usdY + nativeUsd;
  if (!Number.isFinite(spentUsd) || !Number.isFinite(depositUsd)) return null;
  const gapUsd = spentUsd - depositUsd;
  if (gapUsd <= 0) return depositUsd > 0 ? null : 0;
  return gapUsd;
}

/** USD for one leg, or null when it spent something it cannot price. */
function legUsd(units: number | null, price: number | null): number | null {
  if (units === null) return null;
  if (units === 0) return 0;
  return price === null ? null : units * price;
}

/**
 * Deposit-only realized value for an exit: the measured gross withdrawal less
 * the cash the entry spent beyond its deposit (rent + fee + wrap), floored at
 * 0. The rent refund arrives inside the gross delta, so without this a
 * dead-flat round trip books rent as profit. `null` in → `null` out
 * (unpriced exits stay unpriced; they never become 0).
 */
export function netWithdrawnUsd(
  grossWithdrawnUsd: number | null,
  entryOverheadUsd: number,
): number | null {
  if (grossWithdrawnUsd === null) return null;
  if (!Number.isFinite(grossWithdrawnUsd)) return null;
  const overhead = Number.isFinite(entryOverheadUsd) && entryOverheadUsd > 0 ? entryOverheadUsd : 0;
  return Math.max(0, grossWithdrawnUsd - overhead);
}

/** Result of applying the stored entry overhead to an exit's gross withdrawal. */
export interface ExitOverheadApplication {
  /** Measured overhead, or null when absent/zero/non-finite (legacy unknown). */
  readonly entryOverheadUsd: number | null;
  /** Net deposit-only withdrawal; null when gross is unpriced or below overhead. */
  readonly withdrawnUsd: number | null;
}

/**
 * Apply a measured entry overhead to an exit's gross withdrawal. Absent/0
 * overhead resolves to null (unknown, never a fabricated measured 0); gross
 * below a measured overhead is NULL (both-legs-or-NULL — never floor to $0).
 */
export function applyExitEntryOverhead(
  grossWithdrawnUsd: number | null,
  rawEntryOverheadUsd: number | undefined,
): ExitOverheadApplication {
  const entryOverheadUsd =
    rawEntryOverheadUsd !== undefined &&
    Number.isFinite(rawEntryOverheadUsd) &&
    rawEntryOverheadUsd > 0
      ? rawEntryOverheadUsd
      : null;
  if (
    grossWithdrawnUsd !== null &&
    entryOverheadUsd !== null &&
    grossWithdrawnUsd < entryOverheadUsd
  ) {
    return { entryOverheadUsd, withdrawnUsd: null };
  }
  return {
    entryOverheadUsd,
    withdrawnUsd: netWithdrawnUsd(grossWithdrawnUsd, entryOverheadUsd ?? 0),
  };
}

/**
 * All-or-nothing on the USED withdrawn/pending legs: ANY unresolved price for
 * a leg carrying a positive atomic amount poisons both (a partial USD value
 * would mis-state realized PnL). An unused leg (zero withdrawn AND zero
 * pending fee) needs no price — a single-sided exit must not become n/a just
 * because the empty leg's price lookup failed during a rate-limit. price<=0
 * (incl. the negative-cache 0) counts as unresolved, as does a non-finite
 * price (NaN slips past a bare `<= 0` check and would book a NaN realized).
 */
interface ExitAtomics {
  readonly withdrawnX: bigint;
  readonly withdrawnY: bigint;
  readonly pendingFeeX: bigint;
  readonly pendingFeeY: bigint;
}

function parseExitAtomics(
  withdrawnXAtomic: string,
  withdrawnYAtomic: string,
  pendingFeeXAtomic: string,
  pendingFeeYAtomic: string,
): ExitAtomics | null {
  const withdrawnX = parseNonNegativeAtomic(withdrawnXAtomic);
  const withdrawnY = parseNonNegativeAtomic(withdrawnYAtomic);
  const pendingFeeX = parseNonNegativeAtomic(pendingFeeXAtomic);
  const pendingFeeY = parseNonNegativeAtomic(pendingFeeYAtomic);
  if (withdrawnX === null || withdrawnY === null || pendingFeeX === null || pendingFeeY === null) {
    return null;
  }
  return { withdrawnX, withdrawnY, pendingFeeX, pendingFeeY };
}

export function priceExitLegs(
  withdrawnXAtomic: string,
  withdrawnYAtomic: string,
  pendingFeeXAtomic: string,
  pendingFeeYAtomic: string,
  decimalsX: number,
  decimalsY: number,
  priceX: number | undefined,
  priceY: number | undefined,
): PricedExitLegs {
  const atomics = parseExitAtomics(
    withdrawnXAtomic,
    withdrawnYAtomic,
    pendingFeeXAtomic,
    pendingFeeYAtomic,
  );
  if (atomics === null) {
    return { withdrawnUsd: null, pendingFeeUsd: null };
  }
  // Only require a price for a leg that actually carries atomic value.
  const resolvedX = atomics.withdrawnX > 0n || atomics.pendingFeeX > 0n ? usablePrice(priceX) : 0;
  const resolvedY = atomics.withdrawnY > 0n || atomics.pendingFeeY > 0n ? usablePrice(priceY) : 0;
  if (resolvedX === null || resolvedY === null) {
    return { withdrawnUsd: null, pendingFeeUsd: null };
  }
  const withdrawnUsd =
    atomicToUnits(atomics.withdrawnX, decimalsX) * resolvedX +
    atomicToUnits(atomics.withdrawnY, decimalsY) * resolvedY;
  const pendingFeeUsd =
    atomicToUnits(atomics.pendingFeeX, decimalsX) * resolvedX +
    atomicToUnits(atomics.pendingFeeY, decimalsY) * resolvedY;
  if (!Number.isFinite(withdrawnUsd) || !Number.isFinite(pendingFeeUsd)) {
    return { withdrawnUsd: null, pendingFeeUsd: null };
  }
  return {
    withdrawnUsd,
    pendingFeeUsd,
  };
}

function parseNonNegativeAtomic(value: string | undefined): bigint | null {
  if (value === undefined) return 0n;
  try {
    const amount = BigInt(value);
    return amount >= 0n ? amount : null;
  } catch {
    return null;
  }
}

/**
 * Native-SOL direct component: balance delta (SOL leg + rent refund − exit
 * fees − same-mint swept SOL rewards) at the exit SOL price. The close sweeps
 * SOL-denominated LM rewards into native SOL, so the raw balance delta includes
 * them; subtracting them here keeps the reward counted once via its own
 * settlement job (mirroring excludeSameMintRewards on the withdrawn SOL leg).
 */
function nativeNetDeltaAtomic(input: {
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly solRewardAtomic?: string | undefined;
}): bigint | null {
  if (input.beforeNativeSol === null || input.afterNativeSol === null) return null;
  const delta = input.afterNativeSol - input.beforeNativeSol;
  if (delta < 0n) return null;
  const solReward = parseNonNegativeAtomic(input.solRewardAtomic);
  if (solReward === null) return null;
  const netDelta = delta - solReward;
  return netDelta >= 0n ? netDelta : null;
}

function nativeDirectLegAtomic(input: {
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly solSnapshotAtomic: string;
  readonly solRewardAtomic?: string | undefined;
}): bigint | null {
  const netDelta = nativeNetDeltaAtomic(input);
  if (netDelta === null) return null;
  if (netDelta === 0n) {
    // An exact-zero RPC delta against a positive SOL position snapshot is
    // the stale-cache signature (post-close read served the pre-close value).
    // Fall back to the SDK snapshot amount, mirroring the withdrawn-leg
    // measurement, instead of nulling the direct leg permanently.
    if (!snapshotIsPositive(input.solSnapshotAtomic)) return 0n;
    return parseNonNegativeAtomic(input.solSnapshotAtomic);
  }
  return netDelta;
}

function nativeDirectLegUsd(input: {
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly solSnapshotAtomic: string;
  readonly solPriceUsd: number | undefined;
  readonly solRewardAtomic?: string | undefined;
}): number | null {
  const netAtomic = nativeDirectLegAtomic(input);
  if (netAtomic === null) return null;
  if (netAtomic === 0n) return 0;
  const price = usablePrice(input.solPriceUsd);
  if (price === null) return null;
  const usd = atomicToUnits(netAtomic, 9) * price;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/**
 * Native SOL returned by the close OUTSIDE a SOL pool leg: position/bin/ATA
 * rent refund minus exit tx fees (and excluding same-mint swept SOL rewards).
 * On a non-SOL pool this is the matching return leg for the entry's native
 * SOL overhead; including it in gross withdrawal keeps the ledger symmetric
 * with `directLegProceedsUsd` and the entry rent subtraction. On a SOL pool
 * the SOL leg's native delta already contains it, so this adds 0.
 */
export function nonSolNativeExitExtraUsd(input: {
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly solSnapshotAtomic: string;
  readonly solPriceUsd: number | undefined;
  readonly solRewardAtomic?: string | undefined;
}): number | null {
  if (input.tokenXMint === SOL_MINT || input.tokenYMint === SOL_MINT) return 0;
  return nativeDirectLegUsd(input);
}

/** USD of one withdrawn leg when it is direct cash (allowlisted stablecoin), else 0. Null when unpriceable/unmeasured. */
function stableLegDirectUsd(input: {
  readonly mint: string;
  readonly amountAtomic: string;
  readonly decimals: number;
  readonly priceUsd: number | undefined;
  readonly stablecoinMints: ReadonlySet<string>;
  readonly measured: boolean;
}): number | null {
  if (input.mint === SOL_MINT || !input.stablecoinMints.has(input.mint)) return 0;
  // A stablecoin leg supplied by the SDK snapshot (SPL balance enumeration
  // failed) can understate the actual credit; never count it as direct cash.
  if (!input.measured) return null;
  let amount: bigint;
  try {
    amount = BigInt(input.amountAtomic);
  } catch {
    return null;
  }
  if (amount === 0n) return 0;
  if (amount < 0n) return null;
  const price = usablePrice(input.priceUsd);
  if (price === null) return null;
  const usd = atomicToUnits(amount, input.decimals) * price;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/** USD of swept SOL rewards, used when the exact atomic total was not supplied. */
function sweptSolRewardUsd(
  sweptRewards: ReadonlyArray<{ readonly mint: string; readonly amountUsd: number | null }>,
): number | null {
  let total = 0;
  for (const reward of sweptRewards) {
    if (reward.mint !== SOL_MINT) continue;
    if (reward.amountUsd === null || !Number.isFinite(reward.amountUsd) || reward.amountUsd < 0) {
      return null;
    }
    total += reward.amountUsd;
  }
  return Number.isFinite(total) ? total : null;
}

/** USD of swept rewards that are direct cash (allowlisted stablecoin mints only; the rest settle via jobs). */
function stableRewardDirectUsd(
  sweptRewards: ReadonlyArray<{ readonly mint: string; readonly amountUsd: number | null }>,
  stablecoinMints: ReadonlySet<string>,
): number | null {
  let total = 0;
  for (const reward of sweptRewards) {
    if (!stablecoinMints.has(reward.mint)) continue;
    if (reward.amountUsd === null || !Number.isFinite(reward.amountUsd) || reward.amountUsd < 0) {
      return null;
    }
    total += reward.amountUsd;
  }
  return Number.isFinite(total) ? total : null;
}

export interface DirectLegProceedsInput {
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  /** SDK snapshot atomic of the SOL pool leg ("0" when the pool has no SOL leg). */
  readonly solSnapshotAtomic: string;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly withdrawnXAtomic: string;
  readonly withdrawnYAtomic: string;
  /** Measurement provenance for each withdrawn leg; false = SDK snapshot fallback. Defaults true for legacy direct callers. */
  readonly withdrawnXMeasured?: boolean | undefined;
  readonly withdrawnYMeasured?: boolean | undefined;
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly priceX: number | undefined;
  readonly priceY: number | undefined;
  readonly solPriceUsd: number | undefined;
  readonly stablecoinMints: ReadonlySet<string>;
  /** Same-mint swept SOL reward atomic included in the raw native delta (excluded once). */
  readonly solRewardAtomic?: string | undefined;
  readonly sweptRewards: ReadonlyArray<{
    readonly mint: string;
    readonly amountUsd: number | null;
  }>;
  /** Exact swept-reward atomics + decimals (for direct-leg repricing persistence). */
  readonly sweptRewardAtomics?: ReadonlyArray<DirectLegAtomicLeg> | undefined;
}

/**
 * Direct-leg cash proceeds returned by the close transaction that settlement
 * jobs will NOT sell: the native SOL delta (SOL leg unwrap + position/bin
 * rent refund − exit tx fees − same-mint swept SOL rewards), every
 * allowlisted-stablecoin withdrawn leg at exit pricing, and stablecoin swept
 * rewards. Non-stable token legs and rewards are excluded — they are sold by
 * settlement jobs whose post-swap outputs enter the settlement composition
 * separately. Any unmeasurable or unpriceable direct component nulls the
 * total (both-legs-or-NULL): in particular a stablecoin leg whose measurement
 * fell back to the SDK snapshot provenance is unmeasurable.
 */
function netNativeDirectUsd(input: DirectLegProceedsInput, nativeUsd: number): number | null {
  // Legacy/direct callers without an exact SOL reward atomic still get the
  // same exclusion from the priced swept rewards (adapter callers always pass
  // the exact atomic amount).
  if (input.solRewardAtomic !== undefined) return nativeUsd;
  const solRewardUsd = sweptSolRewardUsd(input.sweptRewards);
  if (solRewardUsd === null) return null;
  const net = nativeUsd - solRewardUsd;
  return Number.isFinite(net) && net >= 0 ? net : null;
}

function sumDirectComponents(parts: ReadonlyArray<number | null>): number | null {
  let total = 0;
  for (const part of parts) {
    if (part === null) return null;
    total += part;
  }
  return Number.isFinite(total) && total >= 0 ? total : null;
}

export function computeDirectLegProceedsUsd(input: DirectLegProceedsInput): number | null {
  const nativeUsd = nativeDirectLegUsd(input);
  if (nativeUsd === null) return null;
  const nativeNetUsd = netNativeDirectUsd(input, nativeUsd);
  if (nativeNetUsd === null) return null;
  const legXUsd = stableLegDirectUsd({
    mint: input.tokenXMint,
    amountAtomic: input.withdrawnXAtomic,
    decimals: input.decimalsX,
    priceUsd: input.priceX,
    stablecoinMints: input.stablecoinMints,
    measured: input.withdrawnXMeasured ?? true,
  });
  const legYUsd = stableLegDirectUsd({
    mint: input.tokenYMint,
    amountAtomic: input.withdrawnYAtomic,
    decimals: input.decimalsY,
    priceUsd: input.priceY,
    stablecoinMints: input.stablecoinMints,
    measured: input.withdrawnYMeasured ?? true,
  });
  const rewardUsd = stableRewardDirectUsd(input.sweptRewards, input.stablecoinMints);
  return sumDirectComponents([nativeNetUsd, legXUsd, legYUsd, rewardUsd]);
}

/** Sum of swept reward atomics matching `mint` (exact BN string conversion). */
function rewardAtomicForMint(rewardSlots: ReadonlyArray<ExitRewardSlot>, mint: string): string {
  let total = 0n;
  for (const slot of rewardSlots) {
    if (slot.mint === mint) total += BigInt(slot.amountAtomic.toString());
  }
  return total.toString();
}

/** Append one direct stablecoin leg's atomic descriptor when non-zero. */
function pushStableLegAtomic(
  target: DirectLegAtomicLeg[],
  input: {
    readonly mint: string;
    readonly amountAtomic: string;
    readonly decimals: number;
    readonly stablecoinMints: ReadonlySet<string>;
    readonly measured: boolean;
  },
): boolean {
  if (input.mint === SOL_MINT || !input.stablecoinMints.has(input.mint)) return true;
  if (!input.measured) return false;
  let amount: bigint;
  try {
    amount = BigInt(input.amountAtomic);
  } catch {
    return false;
  }
  if (amount < 0n) return false;
  if (amount > 0n) {
    target.push({
      mint: input.mint,
      amountAtomic: amount.toString(),
      decimals: input.decimals,
    });
  }
  return true;
}

/**
 * Raw atomics behind `computeDirectLegProceedsUsd`: complete (non-null) only
 * when every direct component is MEASURABLE. Pricing is deliberately not
 * required here — an unpriceable direct component nulls the USD total but the
 * persisted atomics let settlement finalization reprice it later.
 */
function parseNonNegativeAtomicText(text: string): bigint | null {
  try {
    const amount = BigInt(text);
    return amount >= 0n ? amount : null;
  } catch {
    return null;
  }
}

function validAtomicDecimals(value: number | null | undefined): number | undefined {
  if (value == null) return undefined;
  if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
  return value;
}

function makeAtomicLeg(
  mint: string,
  amount: bigint,
  decimals: number | undefined,
): DirectLegAtomicLeg {
  return decimals === undefined
    ? { mint, amountAtomic: amount.toString() }
    : { mint, amountAtomic: amount.toString(), decimals };
}

function buildStableRewardAtomics(input: DirectLegProceedsInput): DirectLegAtomicLeg[] | null {
  const rewards: DirectLegAtomicLeg[] = [];
  for (const reward of input.sweptRewardAtomics ?? []) {
    if (!input.stablecoinMints.has(reward.mint)) continue;
    const amount = parseNonNegativeAtomicText(reward.amountAtomic);
    if (amount === null) return null;
    if (amount === 0n) continue;
    rewards.push(makeAtomicLeg(reward.mint, amount, validAtomicDecimals(reward.decimals)));
  }
  return rewards;
}

export function computeDirectLegAtomics(input: DirectLegProceedsInput): DirectLegAtomics | null {
  const nativeAtomic = nativeDirectLegAtomic(input);
  if (nativeAtomic === null) return null;
  const legs: DirectLegAtomicLeg[] = [];
  const xOk = pushStableLegAtomic(legs, {
    mint: input.tokenXMint,
    amountAtomic: input.withdrawnXAtomic,
    decimals: input.decimalsX,
    stablecoinMints: input.stablecoinMints,
    measured: input.withdrawnXMeasured ?? true,
  });
  const yOk = pushStableLegAtomic(legs, {
    mint: input.tokenYMint,
    amountAtomic: input.withdrawnYAtomic,
    decimals: input.decimalsY,
    stablecoinMints: input.stablecoinMints,
    measured: input.withdrawnYMeasured ?? true,
  });
  if (!xOk || !yOk) return null;
  const rewards = buildStableRewardAtomics(input);
  if (rewards === null) return null;
  return { nativeSolAtomic: nativeAtomic.toString(), legs, rewards };
}

/** SDK snapshot atomic of the SOL pool leg ("0" when neither leg is SOL). */
function solSnapshotAtomicFor(input: {
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly snapshotXAtomic: string;
  readonly snapshotYAtomic: string;
}): string {
  if (input.tokenXMint === SOL_MINT) return input.snapshotXAtomic;
  if (input.tokenYMint === SOL_MINT) return input.snapshotYAtomic;
  return "0";
}

function requireEntryGas(
  actualSolBalance: bigint,
  requiredLamports: bigint,
  poolAddress: string,
): Effect.Effect<void, AdapterError> {
  if (actualSolBalance >= requiredLamports) return Effect.void;
  return Effect.fail(
    new AdapterError({
      message: `Insufficient SOL for live entry transaction: required ${formatTokenAmount(requiredLamports, 9)} (direct System Program debits plus ${formatTokenAmount(GAS_RESERVE_LAMPORTS, 9)} reserve for fees, ATA rent and other costs), available ${formatTokenAmount(actualSolBalance, 9)}.`,
      poolAddress,
    }),
  );
}

interface SettledRevenueShare {
  readonly transferInstructions: ReadonlyArray<TransactionInstruction>;
  readonly actualPlatformFeeX: number;
  readonly actualPlatformFeeY: number;
  readonly actualOperatorFeeX: number;
  readonly actualOperatorFeeY: number;
}
function requireConvertibleFees(feeX: number, feeY: number): Effect.Effect<void, AdapterError> {
  if (!Number.isFinite(feeX) || !Number.isFinite(feeY) || (feeX <= 0 && feeY <= 0)) {
    return Effect.fail(new AdapterError({ message: "Cannot convert zero claimed fees" }));
  }
  return Effect.void;
}

function requireFeeConversionOutput(quote: JsonValue): Effect.Effect<string, AdapterError> {
  if (!isObject(quote) || !isStringValue(quote.outAmount)) {
    return Effect.fail(
      new AdapterError({ message: "Jupiter fee conversion returned invalid output" }),
    );
  }
  const quotedOutput = quote.outAmount;
  if (!/^\d+$/.test(quotedOutput) || quotedOutput === "0") {
    return Effect.fail(
      new AdapterError({ message: "Jupiter fee conversion returned invalid output" }),
    );
  }
  return Effect.succeed(quotedOutput);
}
function buildClaimFeesResult(
  signature: string,
  feeX: number,
  feeY: number,
  netFeeX: number,
  netFeeY: number,
  netFeesUsd: number | null,
  settled: SettledRevenueShare,
  feeTransferTxSignature?: string,
) {
  return {
    txSignature: signature,
    feeX,
    feeY,
    platformFeeX: settled.actualPlatformFeeX,
    platformFeeY: settled.actualPlatformFeeY,
    netFeeX,
    netFeeY,
    netFeesUsd,
    ...(feeTransferTxSignature !== undefined ? { feeTransferTxSignature } : undefined),
    ...(settled.actualOperatorFeeX > 0 || settled.actualOperatorFeeY > 0
      ? { operatorFeeX: settled.actualOperatorFeeX, operatorFeeY: settled.actualOperatorFeeY }
      : undefined),
  };
}
function hasPendingRewards(pendingOne: number, pendingTwo: number): boolean {
  if (Number.isFinite(pendingOne) && pendingOne > 0) return true;
  return Number.isFinite(pendingTwo) && pendingTwo > 0;
}

function skipReasonForEmptyRewards(concreteFunctionType: number | undefined): string {
  if (concreteFunctionType === ConcreteFunctionType.LimitOrder) {
    return "pool is LimitOrder function type (no LM rewards)";
  }
  return "no pending rewards";
}

function rewardMintOrUnknown(mint: PublicKey | undefined): string {
  const base58 = mint?.toBase58();
  if (base58 === undefined || base58 === DEFAULT_PUBLIC_KEY) return "unknown";
  return base58;
}

interface RewardClaimSlot {
  readonly mint: PublicKey | undefined;
  readonly amountAtomic: number;
}

function buildRewardClaimSlots(
  rewardInfos: MeteoraDlmmClient["lbPair"]["rewardInfos"],
  pendingOne: number,
  pendingTwo: number,
): RewardClaimSlot[] {
  // Slot mapping per the DLMM layout: rewardOne ↔ rewardInfos[0],
  // rewardTwo ↔ rewardInfos[1].
  return [
    { mint: rewardInfos[0]?.mint, amountAtomic: pendingOne },
    { mint: rewardInfos[1]?.mint, amountAtomic: pendingTwo },
  ].filter((s) => Number.isFinite(s.amountAtomic) && s.amountAtomic > 0);
}

export const makeAdapterLive = (
  createDlmm: DlmmCreate = async (connection, publicKey, options) => {
    const client = await DLMM.create(connection, publicKey, options);
    return wrapSdkRebalancePosition(client);
  },
  createDlmmMultiple: DlmmCreateMultiple = async (connection, poolAddresses) => {
    const clients = await DLMM.createMultiple(connection, poolAddresses);
    return clients.map((client) => wrapSdkRebalancePosition(client));
  },
) =>
  Layer.effect(
    AdapterService,
    Effect.gen(function* () {
      const config = yield* ConfigService;
      const db = yield* DbService;

      const rpcPrimaryUrls = parseRpcPoolUrls(config.solanaRpcUrl, "");
      const rpcPoolUrls = parseRpcPoolUrls(config.solanaRpcUrl, config.solanaRpcFallbackUrl);
      const rpcPrimaryUrlSet = new Set(rpcPrimaryUrls);
      const sendTxRpcUrls = parseRpcPoolUrls(config.solanaSendTxRpcUrl ?? "", "");
      const {
        priorityFeeMicroLamports,
        exitPriorityFeeMicroLamports,
        maxPriorityFeeLamports,
        jitoDontFrontEnabled,
        outboundGuardsEnabled,
      } = resolveTxGuardConfig(config);
      const dynamicPriorityFeeEnabled = config.dynamicPriorityFeeEnabled === true;
      const txLandingRebroadcastEnabled = config.txLandingRebroadcastEnabled === true;
      /** Last RPC-derived per-CU price (raw, unclamped); clamped per tx below. */
      let dynamicPriorityFeeRaw: number | null = null;
      let dynamicPriorityFeeFetchedAtMs = 0;
      const DYNAMIC_PRIORITY_FEE_REFRESH_MS = 10_000;
      /** Signed bytes retained after a successful send for sign-once rebroadcast. */
      const signedTxBytesBySignature = new Map<string, Uint8Array>();
      const MAX_RETAINED_SIGNED_TXS = 64;
      interface RpcEndpoint {
        readonly url: string;
        readonly conn: Connection;
        readonly breaker: CircuitBreaker;
        readonly rateLimitCooldown: RateLimitCooldown;
        readonly tier: "primary" | "fallback" | "send";
        nextRpcStartAt: number;
      }
      const createRpcEndpoint = (url: string, tier: RpcEndpoint["tier"]): RpcEndpoint => ({
        url,
        // Metered fetch: every RPC byte (including SDK-internal DLMM reads
        // on this connection) is counted into the wire-bytes snapshot.
        conn: new Connection(url, { commitment: "confirmed", fetch: meteredFetch }),
        breaker: new CircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 30_000 }),
        rateLimitCooldown: new RateLimitCooldown(),
        tier,
        nextRpcStartAt: 0,
      });
      const rpcEndpoints: RpcEndpoint[] = rpcPoolUrls.map((url) =>
        createRpcEndpoint(url, rpcPrimaryUrlSet.has(url) ? "primary" : "fallback"),
      );
      // Dedicated private submission pool (env-only): sendRawTransaction tries
      // these first and falls back to the read RPC pool only when every send
      // leg is unavailable, reusing the exact signed transaction bytes.
      const sendRpcEndpoints: RpcEndpoint[] = sendTxRpcUrls.map((url) =>
        createRpcEndpoint(url, "send"),
      );
      const wallet = config.walletPrivateKey
        ? yield* Effect.try({
            try: () => Keypair.fromSecretKey(bs58.decode(config.walletPrivateKey)),
            // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
            catch: (cause) => cause as Error,
          }).pipe(
            Effect.catch((err) => {
              logger.error("Failed to load wallet", err);
              return Effect.succeed(null);
            }),
          )
        : null;

      const DLMM_CACHE_TTL_MS = 30 * 60 * 1000;
      const dlmmCacheTtlMs = config.dlmmCacheTtlMs ?? DLMM_CACHE_TTL_MS;
      const rpcIntervalMs = config.rpcMinIntervalMs ?? RPC_MIN_INTERVAL_MS;
      let rpcRoundRobinCursor = 0;
      let nextHeliusRequestAt = 0;

      function paceRpc(endpoint: RpcEndpoint): Effect.Effect<void> {
        return Effect.sync(() => {
          const now = Date.now();
          const waitMs = Math.max(0, endpoint.nextRpcStartAt - now);
          endpoint.nextRpcStartAt = Math.max(now, endpoint.nextRpcStartAt) + rpcIntervalMs;
          return waitMs;
        }).pipe(Effect.flatMap(Effect.sleep));
      }

      function paceAnyRpc(): Effect.Effect<void> {
        const endpoint = rpcEndpoints[rpcRoundRobinCursor % rpcEndpoints.length]!;
        rpcRoundRobinCursor = (rpcRoundRobinCursor + 1) % rpcEndpoints.length;
        return paceRpc(endpoint);
      }

      function pickRpcEndpointInTier(
        tier: RpcEndpoint["tier"],
        excluded: ReadonlySet<RpcEndpoint>,
        allowCooling: boolean,
      ): RpcEndpoint | null {
        const now = Date.now();
        let best: RpcEndpoint | null = null;
        let bestIndex = -1;
        let bestWaitMs = Number.POSITIVE_INFINITY;
        for (let offset = 0; offset < rpcEndpoints.length; offset += 1) {
          const index = (rpcRoundRobinCursor + offset) % rpcEndpoints.length;
          const endpoint = rpcEndpoints[index]!;
          if (endpoint.tier !== tier) continue;
          if (
            excluded.has(endpoint) ||
            endpoint.breaker.getState() === "OPEN" ||
            (!allowCooling && endpoint.rateLimitCooldown.isCooling(now))
          ) {
            continue;
          }
          const waitMs = Math.max(0, endpoint.nextRpcStartAt - now);
          if (waitMs < bestWaitMs) {
            best = endpoint;
            bestIndex = index;
            bestWaitMs = waitMs;
          }
        }
        if (best !== null) rpcRoundRobinCursor = (bestIndex + 1) % rpcEndpoints.length;
        return best;
      }

      /**
       * Sticky-primary endpoint selection: 100% of healthy traffic stays on
       * the primary leg(s); fallback legs are consulted only while every
       * primary leg is cooling/open. As soon as a primary leg recovers
       * (cooldown expires / breaker goes HALF_OPEN) traffic returns to it.
       */
      function pickRpcEndpoint(
        excluded: ReadonlySet<RpcEndpoint>,
        allowCooling: boolean,
      ): RpcEndpoint | null {
        const primary = pickRpcEndpointInTier("primary", excluded, allowCooling);
        if (primary !== null) return primary;
        return pickRpcEndpointInTier("fallback", excluded, allowCooling);
      }

      function selectRpcEndpoint(
        excluded: ReadonlySet<RpcEndpoint>,
        allowRateLimitedEndpoints = false,
      ): RpcEndpoint | null {
        const fresh = pickRpcEndpoint(excluded, false);
        if (fresh !== null || !allowRateLimitedEndpoints) return fresh;
        return pickRpcEndpoint(excluded, true);
      }

      function paceHeliusRequest(): Effect.Effect<void> {
        return Effect.sync(() => {
          const now = Date.now();
          const waitMs = Math.max(0, nextHeliusRequestAt - now);
          nextHeliusRequestAt = Math.max(now, nextHeliusRequestAt) + RPC_MIN_INTERVAL_MS;
          return waitMs;
        }).pipe(Effect.flatMap(Effect.sleep));
      }

      function withRpcTimeout<T>(effect: Effect.Effect<T, Error>): Effect.Effect<T, Error> {
        return effect.pipe(
          Effect.timeoutOrElse({
            duration: RPC_REQUEST_TIMEOUT_MS,
            orElse: () => Effect.fail(new Error("RPC request timeout after 15s")),
          }),
        );
      }

      function rpcCall<T>(
        fn: (conn: Connection) => Promise<T>,
        opts?: {
          readonly allowRateLimitedEndpoints?: boolean;
          readonly skipBackoffRetry?: boolean;
        },
      ): Effect.Effect<T, Error> {
        const allowRateLimited = opts?.allowRateLimitedEndpoints === true;
        const run = (endpoint: RpcEndpoint): Effect.Effect<T, Error> =>
          endpoint.breaker.execute(
            paceRpc(endpoint).pipe(
              Effect.andThen(
                withRpcTimeout(
                  Effect.tryPromise({
                    try: () => fn(endpoint.conn),
                    // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
                    catch: (cause) => cause as Error,
                  }),
                ),
              ),
            ),
            isCircuitBreakerFailure,
          );

        const tried = new Set<RpcEndpoint>();
        const tryBestEndpoint = (): Effect.Effect<T, Error> =>
          Effect.suspend(() => {
            const endpoint = selectRpcEndpoint(tried, allowRateLimited);
            if (endpoint === null) {
              return Effect.fail(
                new CircuitBreakerOpenError({
                  message: "All RPC provider circuits are OPEN",
                }),
              );
            }
            tried.add(endpoint);
            return run(endpoint).pipe(
              Effect.tap(() => Effect.sync(() => endpoint.rateLimitCooldown.clear())),
              Effect.catch((err) => {
                // AX-X 429 dampening + long 401/402/403 quarantine +
                // capability rotation: park a bad leg for its Retry-After
                // window (fallback 30s) so later pools skip it instead of
                // re-hammering it serially. A success above clears the window;
                // all-legs-cooling fails fast with the CircuitBreakerOpenError
                // below, preserving every caller's existing fail-open handling.
                if (isRateLimitError(err)) {
                  recordRpc429Hit();
                  endpoint.rateLimitCooldown.trip(err);
                } else if (isAuthOrQuotaError(err)) {
                  endpoint.rateLimitCooldown.trip(err, Date.now(), AUTH_QUOTA_QUARANTINE_MS);
                }
                if (tried.size < rpcEndpoints.length && isRpcNetworkError(err)) {
                  return Effect.sync(() =>
                    logger.warn("RPC endpoint failed, rotating to next", {
                      url: redactRpcUrl(endpoint.url),
                      error: redactRpcText(err instanceof Error ? err.message : String(err)),
                    }),
                  ).pipe(Effect.andThen(tryBestEndpoint()));
                }
                return Effect.fail(err);
              }),
            );
          });

        // Rotate immediately on 429/5xx/timeout. Only back off after every
        // provider leg failed, so a dead primary never adds its retry delay to
        // a healthy fallback's response.
        const runPool = Effect.suspend(() => {
          tried.clear();
          return tryBestEndpoint();
        });
        return opts?.skipBackoffRetry === true
          ? runPool
          : retryEffectWithBackoff(runPool, RPC_RETRY_OPTIONS);
      }

      /**
       * BR27: bounded HTTP confirmation via getSignatureStatuses polling.
       * Replaces web3's legacy signatureSubscribe WebSocket handshake so every
       * confirmation byte is metered through the HTTP wire meter and no
       * unmetered wss:// socket is opened. Respects an optional
       * lastValidBlockHeight (block-height expiry) and a hard wall-clock timeout.
       */
      /**
       * Opt-in landing monitor (R29): when TX_LANDING_REBROADCAST_ENABLED, the
       * confirmation path re-sends the SAME signed bytes on the ~2 s cadence
       * and runs an authoritative status/`getTransaction` check before it ever
       * reports a failure — the documented "timed out at 60 s but landed at
       * 61 s" incident shape. `expired` requires proven blockhash expiry AND
       * proven non-execution; otherwise the outcome is `unknown`, which callers
       * must not replace.
       */
      function confirmViaLandingMonitor(
        signature: string,
        lastValidBlockHeight?: number,
      ): Effect.Effect<{ readonly value: { readonly err: unknown } }, Error> {
        if (rpcEndpoints.length === 0 && sendRpcEndpoints.length === 0) {
          return Effect.fail(
            new Error(`No RPC connection available to confirm transaction ${signature}`),
          );
        }
        const retained = signedTxBytesBySignature.get(signature);
        const sendOptions = { skipPreflight: true, preflightCommitment: "confirmed" as const };
        // Reads MUST NOT use the submission connection: a send-only endpoint
        // (e.g. the Jito Block Engine URL) cannot serve status/height/tx reads,
        // so a landed transaction would read as absent after the wait. Every
        // read goes through rpcCall — the read RPC pool with provider rotation
        // and the 15s per-attempt timeout wrapper — while sends stay on the
        // send port with the read pool as their documented fallback.
        // The landing wrapper's outer bound covers the WHOLE rotation budget
        // (per-attempt × read legs + pacing): a shorter timer would interrupt
        // the call before rotation to a healthy leg could run.
        const landingRpc: TxLandingRpc = {
          sendOnSendPool: (serialized, skipPreflight, allowReadPoolFallback) =>
            retained === undefined
              ? Effect.fail(new Error("signed transaction bytes unavailable for rebroadcast"))
              : sendRpcEndpoints.length === 0
                ? rpcCall((conn) =>
                    conn.sendRawTransaction(serialized, {
                      ...sendOptions,
                      skipPreflight,
                    }),
                  )
                : sendRawTransaction(
                    serialized,
                    { ...sendOptions, skipPreflight },
                    { allowReadPoolFallback },
                  ).pipe(
                    // Preserve the adapter's failover rule: only a failover-
                    // eligible (or AMBIGUOUS) failure may reach the read pool. A
                    // REFUSAL stops here, and the landing monitor must not hand
                    // the same signed bytes to a provider the submitter withheld
                    // them from (the monitor's own read-pool fallback would).
                    // A combined ambiguity+refusal keeps BOTH facts: the error
                    // carries `readPoolWithheld` so the monitor withholds the
                    // read pool without erasing the unresolved outcome.
                    Effect.catch((err) =>
                      isSendRpcFailoverError(err) || isAmbiguousSendFailure(err)
                        ? Effect.fail(err)
                        : Effect.fail(new TxSendRefusedError(underlyingErrorMessage(err))),
                    ),
                  ),
          sendOnReadPool: (serialized, skipPreflight) =>
            rpcCall((conn) =>
              conn.sendRawTransaction(serialized, { ...sendOptions, skipPreflight }),
            ),
          signatureStatus: (sig) =>
            rpcCall(async (conn) => {
              const response = await conn.getSignatureStatuses([sig], {
                searchTransactionHistory: true,
              });
              const status = response.value[0];
              if (status === null || status === undefined) return null;
              return {
                slot: status.slot,
                confirmations: status.confirmations,
                err: status.err ?? null,
                ...(status.confirmationStatus !== undefined
                  ? { confirmationStatus: status.confirmationStatus }
                  : undefined),
              };
            }),
          blockHeight: () => rpcCall((conn) => conn.getBlockHeight("confirmed")),
          transaction: (sig) =>
            rpcCall(async (conn) => {
              const tx = await conn.getTransaction(sig, {
                maxSupportedTransactionVersion: 0,
                commitment: "confirmed",
              });
              if (tx === null) return null;
              return { meta: tx.meta === null ? null : { err: tx.meta.err ?? null } };
            }),
        };
        const ports = buildLandingPorts(landingRpc, {
          readTimeoutMs: landingReadBudgetMs(rpcEndpoints.length),
        });
        const readBudgetMs = landingReadBudgetMs(rpcEndpoints.length);
        return Effect.tryPromise({
          try: () =>
            sendAndConfirmWithRebroadcast({
              serialized: retained ?? new Uint8Array(),
              signature,
              // The caller's original send already returned this signature; the
              // monitor reads status FIRST and only re-sends when the rebroadcast
              // interval is due. A stalled resend can never delay a confirmation
              // the read endpoint could already serve.
              alreadySubmitted: true,
              sendPort: ports.sendPort,
              readPort: ports.readPort,
              ...(lastValidBlockHeight !== undefined ? { lastValidBlockHeight } : undefined),
              rebroadcastIntervalMs: 2_000,
              pollIntervalMs: 1_500,
              maxWaitMs: CONFIRMATION_TIMEOUT_MS,
              // One SHARED budget for the post-ceiling authoritative probes:
              // three sequential reads at the per-read timeout (35s) would keep
              // confirmation pending ~105s past the ceiling during an outage.
              finalCheckBudgetMs: readBudgetMs,
              skipPreflight: true,
            }),
          // SAFETY: the helper resolves every terminal outcome; a rejection is
          // a transport-level failure normalized to Error here.
          catch: (cause) => cause as Error,
        }).pipe(
          Effect.flatMap((outcome) => landingOutcomeToConfirmation(signature, outcome)),
          Effect.ensuring(Effect.sync(() => signedTxBytesBySignature.delete(signature))),
        );
      }

      function confirmSignatureHttp(
        signature: string,
        lastValidBlockHeight?: number,
      ): Effect.Effect<{ readonly value: { readonly err: unknown } }, Error> {
        if (txLandingRebroadcastEnabled) {
          return confirmViaLandingMonitor(signature, lastValidBlockHeight);
        }
        // oxlint-disable-next-line complexity -- polling loop with status/expiry/timeout branches.
        return Effect.gen(function* () {
          const deadline = Date.now() + CONFIRMATION_TIMEOUT_MS;
          let polls = 0;
          // Fork-possible evidence (a `processed` status with or without an
          // execution error). `processed` means the tx executed in a bank a fork
          // can still skip: an error there may re-execute successfully, and an
          // error-free execution may become rooted. Neither can be booked
          // terminal, and neither lets blockhash expiry prove non-landing.
          let provisionalObserved = false;
          while (true) {
            const response = yield* rpcCall((conn) =>
              conn.getSignatureStatuses([signature], { searchTransactionHistory: true }),
            );
            const status = response.value[0];
            if (status !== null && status !== undefined) {
              const verdict = httpConfirmationVerdict(status);
              // A processed-level error/landing is provisional (fork-possible):
              // only a rooted status settles the outcome.
              if (verdict.kind === "failed") return { value: { err: verdict.error } };
              if (verdict.kind === "landed") return { value: { err: null } };
              if (verdict.kind === "provisional") provisionalObserved = true;
            }
            if (
              lastValidBlockHeight !== undefined &&
              polls % CONFIRMATION_BLOCK_HEIGHT_CHECK_EVERY_POLLS === 0
            ) {
              const height = yield* rpcCall((conn) => conn.getBlockHeight("confirmed"));
              if (height > lastValidBlockHeight) {
                // Expiry is proven, but a copy observed at a fork-possible level
                // may already be rooted on a bank this read cannot see: a retry
                // on `expired` would duplicate the entry/exit. Stay unresolved.
                if (!blockhashExpiryIsConclusive(provisionalObserved)) {
                  return yield* Effect.fail(
                    new TxConfirmError({
                      message: `Transaction ${signature} observed at processed level but not confirmed before blockhash expiry (block height ${height} > lastValidBlockHeight ${lastValidBlockHeight})`,
                      signature,
                      reason: "timeout",
                    }),
                  );
                }
                return yield* Effect.fail(
                  new TxConfirmError({
                    message: `Transaction ${signature} confirmation expired: block height ${height} exceeded lastValidBlockHeight ${lastValidBlockHeight}`,
                    signature,
                    reason: "expired",
                  }),
                );
              }
            }
            if (Date.now() >= deadline) {
              // Ambiguous: the transaction may still land.
              return yield* Effect.fail(
                new TxConfirmError({
                  message: `Transaction ${signature} confirmation timed out`,
                  signature,
                  reason: "timeout",
                }),
              );
            }
            const pollDelayMs =
              CONFIRMATION_POLL_BACKOFF_MS[
                Math.min(polls, CONFIRMATION_POLL_BACKOFF_MS.length - 1)
              ] ?? 1_500;
            yield* Effect.sleep(pollDelayMs);
            polls += 1;
          }
        });
      }

      function confirmSignatureOrFail(
        signature: string,
        lastValidBlockHeight?: number,
      ): Effect.Effect<{ readonly value: { readonly err: unknown } }, Error> {
        return confirmSignatureHttp(signature, lastValidBlockHeight).pipe(
          Effect.catch((err) => Effect.fail(unresolvedOnConfirmFailure(signature, err))),
          Effect.flatMap((confirmation) => {
            const err = confirmation.value.err;
            if (err === null || err === undefined) return Effect.succeed(confirmation);
            return Effect.fail(
              new TxConfirmError({
                message: underlyingErrorMessage(err),
                signature,
                reason: "execution_failed",
              }),
            );
          }),
        );
      }

      /**
       * ENTER confirmation that distinguishes an UNRESOLVED landing from a
       * definite failure. An unknown transaction may still have created the
       * position, so it surfaces as `PositionEnterError{outcome:"unknown"}` with
       * the signature + position identity: the caller persists pending
       * verification instead of rolling back funded prep swaps and retrying —
       * a retry would duplicate an on-chain entry.
       */
      function confirmEntryOrFail(
        signature: string,
        lastValidBlockHeight: number | undefined,
        poolAddress: string,
        positionPubKey: string,
      ): Effect.Effect<void, Error> {
        return confirmSignatureOrFail(signature, lastValidBlockHeight).pipe(
          Effect.map(() => undefined),
          Effect.catch((err) =>
            err instanceof TxUnresolvedError
              ? Effect.fail(
                  new PositionEnterError({
                    message: err.message,
                    poolAddress,
                    positionPubKey,
                    outcome: "unknown",
                    stage: "confirm",
                    submittedTxSignature: signature,
                    cause: err,
                  }),
                )
              : Effect.fail(err),
          ),
        );
      }

      function assertSerializedTxSize(
        serialized: Uint8Array | Buffer,
        context: string,
      ): Effect.Effect<void, AdapterError> {
        const size = serialized.length;
        if (size <= PACKET_DATA_SIZE) return Effect.void;
        const message = `[tx-size] ${context} serialized transaction is ${size} bytes > ${PACKET_DATA_SIZE}-byte Solana limit — refusing to broadcast`;
        logger.error(message, { context, size, limit: PACKET_DATA_SIZE });
        return Effect.fail(new AdapterError({ message }));
      }

      function runSendOnEndpoint(
        endpoint: RpcEndpoint,
        serialized: Uint8Array | Buffer,
        options: { readonly skipPreflight: boolean; readonly preflightCommitment: "confirmed" },
      ): Effect.Effect<string, Error> {
        return endpoint.breaker.execute(
          paceRpc(endpoint).pipe(
            Effect.andThen(
              withRpcTimeout(
                Effect.tryPromise({
                  try: () => endpoint.conn.sendRawTransaction(serialized, options),
                  // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
                  catch: (cause) => cause as Error,
                }),
              ),
            ),
          ),
          isCircuitBreakerFailure,
        );
      }

      function sendRawTransaction(
        serialized: Uint8Array | Buffer,
        options: { readonly skipPreflight: boolean; readonly preflightCommitment: "confirmed" },
        // A payload a provider already REFUSED must never be handed to the read
        // pool: the landing monitor tracks refusal per payload and withholds its
        // own read-port send, and this flag withholds the adapter's internal
        // fallback for the same bytes.
        policy: { readonly allowReadPoolFallback?: boolean | undefined } = {},
      ): Effect.Effect<string, Error> {
        // One tracker for the WHOLE operation: ambiguity from an earlier leg must
        // survive a later definite refusal/breaker error (see terminal()).
        const evidence = new SendSubmissionEvidence();
        return Effect.gen(function* () {
          yield* assertSerializedTxSize(serialized, "sendRawTransaction");
          // Opt-in dynamic fee estimator: a non-blocking background refresh
          // primes the cache for the NEXT tx (this tx was priced before
          // signing, so waiting could only delay submission). Static/cached
          // price until an estimate lands.
          yield* scheduleDynamicPriorityFeeRefresh();
          if (sendRpcEndpoints.length === 0) {
            return yield* rpcCall((conn) => conn.sendRawTransaction(serialized, options));
          }
          const fallbackToReadPool = (): Effect.Effect<string, Error> =>
            policy.allowReadPoolFallback === false
              ? Effect.fail(
                  new Error(
                    "send legs exhausted; read-pool fallback withheld for a refused payload",
                  ),
                )
              : rpcCall((conn) => conn.sendRawTransaction(serialized, options));
          const tried = new Set<RpcEndpoint>();
          const trySendEndpoint = (): Effect.Effect<string, Error> =>
            Effect.suspend(() => {
              const now = Date.now();
              const endpoint = sendRpcEndpoints.find(
                (candidate) =>
                  !tried.has(candidate) &&
                  candidate.breaker.getState() !== "OPEN" &&
                  !candidate.rateLimitCooldown.isCooling(now),
              );
              if (endpoint === undefined) return fallbackToReadPool();
              tried.add(endpoint);
              return runSendOnEndpoint(endpoint, serialized, options).pipe(
                Effect.tap(() => Effect.sync(() => endpoint.rateLimitCooldown.clear())),
                Effect.catch((err) => {
                  evidence.record(err);
                  if (isRateLimitError(err)) {
                    endpoint.rateLimitCooldown.trip(err);
                  } else if (isAuthOrQuotaError(err)) {
                    endpoint.rateLimitCooldown.trip(err, Date.now(), AUTH_QUOTA_QUARANTINE_MS);
                  }
                  // A refusal is DEFINITE only when no earlier attempt could have
                  // forwarded these bytes; terminal() preserves that evidence.
                  if (!isSendRpcFailoverError(err)) return Effect.fail(evidence.terminal(err));
                  logger.warn("Send-tx RPC endpoint failed — trying next send leg / read pool", {
                    url: redactRpcUrl(endpoint.url),
                    error: redactRpcText(err instanceof Error ? err.message : String(err)),
                  });
                  if (tried.size < sendRpcEndpoints.length) return trySendEndpoint();
                  return fallbackToReadPool();
                }),
              );
            });
          return yield* trySendEndpoint();
        }).pipe(
          // Every terminal path runs through the tracker: a read-pool refusal (or
          // a breaker error) after an ambiguous leg must not read as "not sent".
          Effect.catch((err) => Effect.fail(evidence.terminal(err))),
          Effect.tap((signature) =>
            Effect.sync(() => {
              if (!txLandingRebroadcastEnabled) return;
              // Retain the SIGNED bytes exactly as sent: a rebroadcast re-sends
              // these verbatim, so it can never produce a second distinct
              // transaction. Bounded LRU (Map insertion order).
              signedTxBytesBySignature.delete(signature);
              signedTxBytesBySignature.set(signature, new Uint8Array(serialized));
              while (signedTxBytesBySignature.size > MAX_RETAINED_SIGNED_TXS) {
                const oldest = signedTxBytesBySignature.keys().next().value;
                if (oldest === undefined) break;
                signedTxBytesBySignature.delete(oldest);
              }
            }),
          ),
        );
      }

      /** Apply one estimator result to the cache slot (retire or replace). */
      function retireDynamicPriorityFee(source: string): void {
        if (dynamicPriorityFeeRaw !== null) {
          logger.warn("[priority-fee] dynamic estimate retired — using static policy", { source });
        }
        dynamicPriorityFeeRaw = null;
      }

      function applyDynamicPriorityFeeEstimate(estimate: DynamicPriorityFeeEstimate | null): void {
        const raw = nextDynamicPriorityFeeRaw(estimate);
        if (raw === null) {
          retireDynamicPriorityFee(estimate?.source ?? "unavailable");
          return;
        }
        dynamicPriorityFeeRaw = raw;
        logger.info("[priority-fee] dynamic estimate cached", {
          source: estimate?.source ?? "unknown",
          rawMicroLamports: raw,
          clamped: estimate?.clamped ?? false,
          sampleCount: estimate?.sampleCount ?? 0,
        });
      }

      /**
       * Warm the dynamic priority-fee cache (opt-in). The estimator runs as a
       * bounded BACKGROUND refresh: the transaction being sent is already
       * priced and signed, so awaiting a (up to 5s) estimate here could only
       * delay submission and confirmation — including EXITs and rebroadcasts.
       * The next transaction picks up whatever the cache holds.
       *
       * Cache transitions are explicit (`nextDynamicPriorityFeeRaw`): a
       * provider failure or a static-fallback estimate RETIRES the cached
       * value so the configured static policy (including the exit-specific
       * price) takes over again, and a valid zero estimate is kept as a real
       * "pay nothing" print.
       */
      function primeDynamicPriorityFee(): Effect.Effect<void, never> {
        if (!dynamicPriorityFeeEnabled) return Effect.void;
        if (Date.now() - dynamicPriorityFeeFetchedAtMs < DYNAMIC_PRIORITY_FEE_REFRESH_MS) {
          return Effect.void;
        }
        const rpcUrl = rpcEndpoints[0]?.url ?? "";
        if (rpcUrl.length === 0) return Effect.void;
        dynamicPriorityFeeFetchedAtMs = Date.now();
        return Effect.gen(function* () {
          const estimate = yield* Effect.tryPromise({
            try: () =>
              resolveDynamicPriorityFeeEstimate({
                rpcUrl,
                computeUnitLimit: MAX_TRANSACTION_COMPUTE_UNITS,
                maxFeeLamports: maxPriorityFeeLamports,
                fallbackMicroLamports: priorityFeeMicroLamports,
                percentile: 75,
              }),
            // SAFETY: the estimator itself never rejects (it degrades to the
            // static fallback), but tryPromise keeps a defensive boundary.
            catch: (cause) => cause as Error,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          applyDynamicPriorityFeeEstimate(estimate);
        });
      }

      /**
       * Kick the (possibly due) fee refresh without blocking the send. The
       * daemon fiber outlives the caller's scope; every failure inside is
       * already swallowed.
       */
      function scheduleDynamicPriorityFeeRefresh(): Effect.Effect<void, never> {
        return primeDynamicPriorityFee().pipe(Effect.forkDetach, Effect.as(undefined));
      }

      function isSetComputeUnitPriceInstruction(instruction: TransactionInstruction): boolean {
        return (
          instruction.programId.equals(ComputeBudgetProgram.programId) &&
          instruction.data.length === 9 &&
          instruction.data[0] === 3
        );
      }

      function priorityFeeInstructionsFor(
        instructions: ReadonlyArray<TransactionInstruction>,
        isExit: boolean,
      ): TransactionInstruction[] {
        // Legacy + compiled paths share ONE selection so a cached dynamic
        // estimate applies identically to both transaction formats.
        const selected = selectedPriorityFeeInstruction(
          resolveComputeUnitLimit(instructions),
          priorityFeeSelection(isExit),
        );
        return selected === undefined ? [] : [selected];
      }

      function withJitoDontFrontAccount(
        instructions: ReadonlyArray<TransactionInstruction>,
      ): TransactionInstruction[] {
        if (!jitoDontFrontEnabled) return [...instructions];
        const markerPresent = instructions.some((instruction) =>
          instruction.keys.some((key) => key.pubkey.equals(JITO_DONTFRONT_PUBKEY)),
        );
        if (markerPresent) return [...instructions];
        const guardIndex = instructions.findIndex(
          (instruction) => !instruction.programId.equals(ComputeBudgetProgram.programId),
        );
        if (guardIndex === -1) return [...instructions];
        const next = [...instructions];
        const target = next[guardIndex];
        if (target !== undefined) next[guardIndex] = appendJitoDontFrontAccount(target, true);
        return next;
      }

      function withGuardedInstructions(
        instructions: ReadonlyArray<TransactionInstruction>,
        isExit: boolean,
        includeJitoDontFront: boolean,
      ): TransactionInstruction[] {
        const next = [...instructions];
        const feeInstructions = priorityFeeInstructionsFor(instructions, isExit);
        if (feeInstructions.length > 0) {
          const feeInstruction = feeInstructions[0]!;
          const existingIndex = next.findIndex(isSetComputeUnitPriceInstruction);
          if (existingIndex === -1) next.unshift(feeInstruction);
          else next[existingIndex] = feeInstruction;
        }
        return includeJitoDontFront ? withJitoDontFrontAccount(next) : next;
      }

      function legacyTransactionWireSize(tx: Transaction): number {
        const message = tx.serializeMessage();
        const requiredSignatures = message[0] ?? 0;
        return 1 + requiredSignatures * 64 + message.length;
      }

      function legacyTransactionWireSizeOrNull(tx: Transaction): number | null {
        try {
          return legacyTransactionWireSize(tx);
        } catch {
          return null;
        }
      }

      function applyLegacyTransactionGuards(
        tx: Transaction,
        isExit: boolean,
        includeJitoDontFront: boolean,
      ): void {
        if (!outboundGuardsEnabled) return;
        const original = tx.instructions;
        const guarded = withGuardedInstructions(original, isExit, includeJitoDontFront);
        const unchanged =
          guarded.length === original.length &&
          guarded.every((instruction, index) => instruction === original[index]);
        if (unchanged) return;
        tx.instructions = guarded;
        let fits = false;
        try {
          fits = legacyTransactionWireSize(tx) <= PACKET_DATA_SIZE;
        } catch {
          fits = false;
        }
        if (!fits) tx.instructions = original;
      }

      /** Priority-fee policy passed to the shared legacy + compiled fee selectors. */
      function priorityFeeSelection(isExit: boolean): PriorityFeeSelection {
        return {
          dynamicMicroLamports: dynamicPriorityFeeRaw,
          microLamports: priorityFeeMicroLamports,
          exitMicroLamports: exitPriorityFeeMicroLamports,
          maxFeeLamports: maxPriorityFeeLamports,
          isExit,
        };
      }

      /**
       * Full DLMM clients are expensive (~0.6 MB each: an Anchor Program plus
       * decoded state) and were previously retained for the whole TTL across
       * every scanned pool. Bound them to the recently-used active set: an LRU
       * touch moves a pool to the newest slot, and eviction DELETES the map
       * entry so the client (and its Program) becomes collectable. Pools outside
       * the bound re-create on demand; their immutable metadata stays in the
       * separate bounded cache below.
       */
      const DLMM_CLIENT_CACHE_MAX = 32;
      const POOL_META_CACHE_MAX = 2000;
      const POOL_META_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

      const dlmmClientCache = new BoundedTtlMap<string, MeteoraDlmmClient>({
        maxEntries: DLMM_CLIENT_CACHE_MAX,
        ttlMs: dlmmCacheTtlMs,
      });
      const poolMetaCache = new BoundedTtlMap<string, PoolImmutableMeta>({
        maxEntries: POOL_META_CACHE_MAX,
        ttlMs: POOL_META_CACHE_TTL_MS,
      });

      function numberOrNull(value: number | undefined): number | null {
        return value !== undefined && Number.isFinite(value) ? value : null;
      }

      function poolImmutableMetaFromClient(client: MeteoraDlmmClient): PoolImmutableMeta {
        const lbPair = client.lbPair;
        const params = lbPair.parameters;
        return {
          tokenXMint: lbPair.tokenXMint.toBase58(),
          tokenYMint: lbPair.tokenYMint.toBase58(),
          tokenXDecimals: Number(client.tokenX.mint.decimals),
          tokenYDecimals: Number(client.tokenY.mint.decimals),
          tokenXProgramId: client.tokenX.owner?.toBase58() ?? "",
          tokenYProgramId: client.tokenY.owner?.toBase58() ?? "",
          reserveX: lbPair.reserveX.toBase58(),
          reserveY: lbPair.reserveY.toBase58(),
          binStep: Number(lbPair.binStep),
          baseFactor: numberOrNull(params?.baseFactor),
          baseFeePowerFactor: numberOrNull(params?.baseFeePowerFactor),
          protocolShare: numberOrNull(params?.protocolShare),
          baseFeeRate: resolveDlmmBaseFeeRate(client),
        };
      }

      /** Insert/touch an immutable-metadata entry; eviction actually deletes. */
      function rememberPoolMeta(poolAddress: string, client: MeteoraDlmmClient): PoolImmutableMeta {
        const meta = poolImmutableMetaFromClient(client);
        poolMetaCache.set(poolAddress, meta);
        return meta;
      }

      /** Insert/touch a full client in the LRU; oldest entries are deleted. */
      function rememberDlmmClient(poolAddress: string, client: MeteoraDlmmClient): void {
        dlmmClientCache.set(poolAddress, client);
        rememberPoolMeta(poolAddress, client);
      }

      function getDlmm(poolAddress: string): Effect.Effect<MeteoraDlmmClient, Error> {
        const cached = dlmmClientCache.get(poolAddress);
        if (cached !== null) return Effect.succeed(cached);
        return Effect.gen(function* () {
          const pubkey = yield* Effect.try({
            try: () => new PublicKey(poolAddress),
            // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
            catch: (cause) => cause as Error,
          });
          const client = yield* rpcCall((conn) => createDlmm(conn, pubkey));
          rememberDlmmClient(poolAddress, client);
          return client;
        }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              dlmmClientCache.delete(poolAddress);
            }),
          ),
        );
      }

      /**
       * Immutable pool metadata without retaining a full DLMM client when the
       * active-set LRU has already evicted it. A cache miss creates one client,
       * extracts the metadata, and lets the LRU own the instance (it may be
       * evicted immediately when the active set is full).
       */
      function getPoolImmutableMeta(poolAddress: string): Effect.Effect<PoolImmutableMeta, Error> {
        const cached = poolMetaCache.get(poolAddress);
        if (cached !== null) return Effect.succeed(cached);
        return getDlmm(poolAddress).pipe(
          Effect.map((client) => rememberPoolMeta(poolAddress, client)),
        );
      }

      // Chunk size == client-cache bound: prefetching more clients than the LRU
      // retains evicts the earliest ones before the scan consumes them, and the
      // scan then rebuilds each on demand (an eviction cascade that discards the
      // batch work). A pool beyond the bound is created on demand.
      const DLMM_BATCH_CHUNK_SIZE = DLMM_CLIENT_CACHE_MAX;

      function seedDlmmCache(poolAddress: string, client: MeteoraDlmmClient): void {
        rememberDlmmClient(poolAddress, client);
      }

      function prefetchSingleDlmm(
        poolAddress: string,
        pubkey: PublicKey,
      ): Effect.Effect<void, never> {
        return rpcCall((conn) => createDlmm(conn, pubkey)).pipe(
          Effect.tap((client) => Effect.sync(() => seedDlmmCache(poolAddress, client))),
          Effect.catch((err) =>
            Effect.sync(() => {
              logger.warn("DLMM single fallback create failed after batch prefetch", {
                pool: poolAddress,
                error: err instanceof Error ? err.message : String(err),
              });
            }),
          ),
          Effect.asVoid,
        );
      }

      function distributePrefetchedDlmmClients(
        chunk: ReadonlyArray<string>,
        pubkeys: ReadonlyArray<PublicKey>,
        clients: ReadonlyArray<MeteoraDlmmClient>,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const byAddress = new Map<string, MeteoraDlmmClient>();
          for (let i = 0; i < chunk.length; i += 1) {
            const client = clients[i];
            if (client !== undefined) {
              byAddress.set(client.pubkey?.toBase58() ?? chunk[i]!, client);
            }
          }
          for (let i = 0; i < chunk.length; i += 1) {
            const address = chunk[i]!;
            const client = byAddress.get(address);
            if (client !== undefined) seedDlmmCache(address, client);
            else yield* prefetchSingleDlmm(address, pubkeys[i]!);
          }
        });
      }

      function prefetchDlmmChunk(chunk: ReadonlyArray<string>): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const pubkeys = chunk.map((address) => new PublicKey(address));
          const clients = yield* rpcCall((conn) => createDlmmMultiple(conn, pubkeys)).pipe(
            Effect.catch((err) => {
              logger.warn("DLMM batch prefetch failed — falling back to single creates", {
                pools: chunk.length,
                error: err instanceof Error ? err.message : String(err),
              });
              return Effect.succeed(null);
            }),
          );
          if (clients === null) {
            for (let i = 0; i < chunk.length; i += 1) {
              yield* prefetchSingleDlmm(chunk[i]!, pubkeys[i]!);
            }
            return;
          }
          yield* distributePrefetchedDlmmClients(chunk, pubkeys, clients);
        });
      }

      /**
       * Batch-prefetch cold DLMM clients via `DLMM.createMultiple` (chunked)
       * into the same TTL cache `getDlmm` reads, so the first scan of N new
       * pools costs ~4 RPC rounds instead of N single `DLMM.create` reads.
       * Any batch failure falls back cleanly to per-pool `DLMM.create`.
       */
      function prefetchDlmms(poolAddresses: readonly string[]): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const unique = canonicalPoolAddresses(poolAddresses)
            .filter((address) => !dlmmClientCache.hasFresh(address))
            // Never insert more clients than the LRU can retain: prefetch is a
            // warming hint, and a larger batch would evict what it just warmed.
            .slice(0, DLMM_CLIENT_CACHE_MAX);
          for (let offset = 0; offset < unique.length; offset += DLMM_BATCH_CHUNK_SIZE) {
            const chunk = unique.slice(offset, offset + DLMM_BATCH_CHUNK_SIZE);
            yield* prefetchDlmmChunk(chunk);
          }
        }).pipe(Effect.catch(() => Effect.void));
      }

      // ─── Sliced position discovery (BR3) ───────────────────────────────────
      // web3 returns account.data as a Buffer for base64+sliced reads at
      // runtime, but its typings widen it to ParsedAccountData; normalize
      // both shapes defensively (Buffer subarray vs [base64, "base64"]).
      function slicedBytes(data: Buffer | [string, string]): Uint8Array {
        return Buffer.isBuffer(data) ? data : Buffer.from(data[0], "base64");
      }

      interface PositionHeadRow {
        readonly pubkey: PublicKey;
        readonly poolAddress: string;
        /** Decoded only on the ownerless (pool-wide) crawl; undefined otherwise. */
        readonly owner?: string | undefined;
      }

      interface PositionHeadRead {
        readonly slot: number;
        readonly rows: ReadonlyArray<PositionHeadRow>;
      }

      interface PositionSliceRow {
        readonly pubkey: string;
        readonly poolAddress: string;
        readonly owner: string | null;
        readonly lowerBinId: number | null;
        readonly upperBinId: number | null;
      }

      /**
       * Identity-only reconcile reads use the head slice alone. Range reads
       * pair that contextual head with a tail read pinned to its slot on the
       * SAME RPC connection: head and tail fetched through separate `rpcCall`
       * rotations could land on different endpoints, and a lagging tail
       * endpoint rejected every `minContextSlot` with "Minimum context slot
       * has not been reached" (field noise + lost range sync 2026-12-14/15).
       * An unavailable or older tail preserves the identity with an unknown
       * range so it cannot be mistaken for an absent position or range 0-0.
       */
      function fetchPositionHeads(
        walletAddress: string | null,
        lbPairAddress?: string,
      ): Effect.Effect<PositionHeadRead, Error> {
        return rpcCall((conn) => fetchPositionHeadsOn(conn, walletAddress, lbPairAddress));
      }

      async function fetchPositionHeadsOn(
        conn: Connection,
        walletAddress: string | null,
        lbPairAddress?: string,
      ): Promise<PositionHeadRead> {
        // Ownerless (null wallet) is the explorer's pool-wide crawl: no
        // owner memcmp, and a 72 B slice so `owner@40` decodes locally.
        const filters = [positionV2Filter()];
        if (walletAddress !== null) {
          filters.push(positionOwnerFilter(new PublicKey(walletAddress)));
        }
        if (lbPairAddress !== undefined) {
          filters.push(positionLbPairFilter(new PublicKey(lbPairAddress)));
        }
        const response = await conn.getProgramAccounts(DLMM_PROGRAM_ID, {
          encoding: "base64",
          filters,
          dataSlice:
            walletAddress === null ? { offset: 0, length: 72 } : { ...POSITION_HEAD_SLICE },
          withContext: true,
        });
        const rows: PositionHeadRow[] = [];
        for (const head of response.value) {
          // SAFETY: encoding:"base64" returns Buffer data at runtime
          // (verified live); slicedBytes also handles the [b64,enc] tuple.
          const bytes = slicedBytes(head.account.data as Buffer);
          const pool = decodePositionHead(bytes);
          if (pool !== null) {
            const owner = walletAddress === null ? decodePositionOwner(bytes) : null;
            rows.push({
              pubkey: head.pubkey,
              poolAddress: pool.toBase58(),
              owner: owner?.toBase58(),
            });
          }
        }
        return { slot: response.context.slot, rows };
      }

      async function fetchPositionTailsOn(
        conn: Connection,
        slot: number,
        headRows: ReadonlyArray<PositionHeadRow>,
      ): Promise<Map<string, { lowerBinId: number; upperBinId: number }>> {
        const tails = new Map<string, { lowerBinId: number; upperBinId: number }>();
        for (let i = 0; i < headRows.length; i += 100) {
          const chunk = headRows.slice(i, i + 100);
          let response: Awaited<ReturnType<Connection["getMultipleAccountsInfoAndContext"]>> | null;
          try {
            response = await conn.getMultipleAccountsInfoAndContext(
              chunk.map((row) => row.pubkey),
              {
                dataSlice: { ...POSITION_TAIL_SLICE },
                minContextSlot: slot,
              },
            );
          } catch (err) {
            logger.warn("Position range tail unavailable; preserving identity without range", {
              headSlot: slot,
              err: String(err),
            });
            continue;
          }
          if (response.context.slot < slot) {
            logger.warn("Position range tail is older than its head; preserving unknown range", {
              headSlot: slot,
              tailSlot: response.context.slot,
            });
            continue;
          }
          response.value.forEach((info, idx) => {
            const row = chunk[idx];
            if (info === null || row === undefined || !info.owner.equals(DLMM_PROGRAM_ID)) return;
            // SAFETY: same base64+slice runtime shape as heads above.
            const decoded = decodePositionTail(slicedBytes(info.data as Buffer));
            if (decoded !== null) tails.set(row.pubkey.toBase58(), decoded);
          });
        }
        return tails;
      }

      function fetchPositionSlices(
        walletAddress: string | null,
        lbPairAddress?: string,
      ): Effect.Effect<{ slot: number; rows: ReadonlyArray<PositionSliceRow> }, Error> {
        return rpcCall(async (conn) => {
          const { slot, rows: headRows } = await fetchPositionHeadsOn(
            conn,
            walletAddress,
            lbPairAddress,
          );
          const tails = await fetchPositionTailsOn(conn, slot, headRows);
          return {
            slot,
            rows: headRows.map((row) => {
              const tail = tails.get(row.pubkey.toBase58());
              return {
                pubkey: row.pubkey.toBase58(),
                poolAddress: row.poolAddress,
                owner: row.owner ?? null,
                lowerBinId: tail?.lowerBinId ?? null,
                upperBinId: tail?.upperBinId ?? null,
              };
            }),
          };
        });
      }

      // ─── Token metadata cache ──────────────────────────────────────────────

      // TokenMeta and HeliusAssetResponse live at module scope (shared with the
      // module-level price/metadata parsers below).

      // Token metadata is resolved keyless-first (standard RPC, then Helius DAS
      // last). The Helius path is the only keyed call and should be hit at most
      // ~once per token per day. The value stores { meta, fetchedAt } so the
      // cache can be persisted to the SQLite `metadata` table (surviving
      // restarts) and written back on startup.
      const tokenMetaCache = new Map<string, CacheEntry>();
      const HELIUS_ASSET_CACHE_TTL_MS = 5 * 60 * 1000;
      const TOKEN_META_NAMESPACE = TOKEN_META_CACHE_NAMESPACE;

      // Seed the in-memory token-metadata cache from the persisted SQLite copy
      // so a restart does not re-burn keyed Helius lookups for already-known
      // tokens. Fail-open: a missing/corrupt persisted value yields an empty
      // cache and the first lookup repopulates it.
      yield* loadPersistedCache(db, TOKEN_META_NAMESPACE).pipe(
        Effect.andThen((map) => {
          for (const [mint, entry] of map) tokenMetaCache.set(mint, entry);
          trimOldestCacheEntries(tokenMetaCache, 5000);
          return Effect.void;
        }),
        Effect.catch(() => Effect.void),
      );

      // Mint authorities are quasi-static (revocation is one-way), so a long TTL
      // is safe and keeps the per-cycle safety screening to one RPC call per
      // mint per hour.
      const MINT_AUTHORITIES_CACHE_TTL_MS = 60 * 60 * 1000;
      const MAX_MINT_AUTHORITIES_CACHE_ENTRIES = 5000;
      interface MintAuthoritiesEntry {
        readonly mintAuthority: string | null;
        readonly freezeAuthority: string | null;
        readonly transferFeeEnabled: boolean;
        readonly tokenProgram: "token" | "token-2022";
        readonly token2022Safe: boolean;
        readonly token2022RejectReasons: ReadonlyArray<string>;
        readonly token2022Extensions: ReadonlyArray<string>;
        readonly fetchedAt: number;
      }
      type MintAuthoritiesResult = Omit<MintAuthoritiesEntry, "fetchedAt">;
      const mintAuthoritiesCache = new Map<string, MintAuthoritiesEntry>();

      // Active-bin memo (issue: the audit's RPC dedup — getActiveBin is fetched
      // TWICE per pool per cycle: once in getPoolState, once in getBinArray, and
      // getBinsAroundActiveBin re-fetches the same bin array getActiveBin just
      // loaded). A SHORT TTL serves the within-cycle pair (ms apart) without
      // going stale across cycles (the active bin moves with every swap). The
      // DLMM instance itself is cached 5 min; this memo is strictly tighter.
      // getBinArray additionally fetches bins-around FIRST (its verified
      // snapshot carries the active bin + price), so a cold getBinArray no
      // longer pays a separate active-bin fetch whose result it discarded;
      // memoizedActiveBin runs there only on the bins-failure report path.
      const ACTIVE_BIN_MEMO_TTL_MS = 3_000;
      const activeBinMemo = new Map<string, ActiveBinMemo>();

      // BR15: bins-around memo separate from the active-bin price memo. The
      // ±20-bin reserve window (~8 KB base64 per pool) is reused across scan
      // cycles for scanInterval-derived TTL while getPoolState still refreshes
      // active bin/price every cycle. Keyed by pool + halfRange so a caller
      // asking for a different window never gets the wrong slice; invalidated
      // with the other balance/position caches on every mutating tx.
      const binsAroundMemoTtlMs = resolveBinsAroundMemoTtlMs(config.scanIntervalMs);
      const binsAroundMemo = new Map<string, BinsAroundMemo>();
      let binsAroundMemoGeneration = 0;

      function binsAroundMemoKey(poolAddress: string, halfRange: number): string {
        return `${poolAddress}|${halfRange}`;
      }

      function pruneBinsAroundMemo(now: number): void {
        for (const [key, memo] of binsAroundMemo) {
          if (now - memo.fetchedAt >= binsAroundMemoTtlMs) {
            binsAroundMemo.delete(key);
          }
        }
      }

      function recordBinsAroundMemo(
        poolAddress: string,
        halfRange: number,
        bins: MeteoraDlmmBinsAround,
        startedAt: number,
        startedGeneration: number,
      ): void {
        if (startedGeneration !== binsAroundMemoGeneration) return;
        const key = binsAroundMemoKey(poolAddress, halfRange);
        const existing = binsAroundMemo.get(key);
        if (existing !== undefined && existing.fetchedAt > startedAt) return;
        const now = Date.now();
        pruneBinsAroundMemo(now);
        binsAroundMemo.set(key, { halfRange, bins, fetchedAt: now });
        trimOldestCacheEntries(binsAroundMemo, 2000);
      }

      // Opportunistic eviction: pools rotate out of the active set, and in
      // paper mode no mutation ever clears the memo — without pruning, dropped
      // pools' bin arrays would accumulate unboundedly. Each read prunes the
      // entries that have aged past the TTL, bounding the map by the pools
      // touched within one TTL window (the active set).
      function pruneActiveBinMemo(): void {
        const now = Date.now();
        for (const [addr, memo] of activeBinMemo) {
          if (now - memo.fetchedAt >= ACTIVE_BIN_MEMO_TTL_MS) {
            activeBinMemo.delete(addr);
          }
        }
      }

      // BR19a: deterministic per-pool binId → price cache. A DLMM bin's
      // priceU128 is immutable for a given (pool, binId) — swaps move
      // amounts/supply, never the bin price — so a price observed from a
      // sliced bin slot or a ±20-bin window can serve later active-bin
      // reads for the SAME activeId without fetching the 144 B slot again.
      // Freshness is preserved because activeId is still read every cycle
      // (batched by prefetchActiveSlices); only the immutable price is cached.
      const MAX_BIN_PRICE_POOLS = 600;
      const MAX_BIN_PRICE_ENTRIES_PER_POOL = 512;
      const binPriceCache = new Map<string, Map<number, string>>();

      function cacheBinPrice(poolAddress: string, binId: number, price: string): void {
        const parsed = Number(price);
        if (price === "" || !Number.isFinite(parsed) || parsed <= 0) return;
        let poolPrices = binPriceCache.get(poolAddress);
        if (poolPrices === undefined) {
          poolPrices = new Map<number, string>();
          binPriceCache.set(poolAddress, poolPrices);
        }
        poolPrices.delete(binId);
        poolPrices.set(binId, price);
        while (poolPrices.size > MAX_BIN_PRICE_ENTRIES_PER_POOL) {
          const oldest = poolPrices.keys().next().value;
          if (oldest === undefined) break;
          poolPrices.delete(oldest);
        }
        while (binPriceCache.size > MAX_BIN_PRICE_POOLS) {
          const oldestPool = binPriceCache.keys().next().value;
          if (oldestPool === undefined) break;
          binPriceCache.delete(oldestPool);
        }
      }

      function cacheBinPrices(
        poolAddress: string,
        bins: ReadonlyArray<{ readonly binId: number; readonly price: string }>,
      ): void {
        for (const bin of bins) cacheBinPrice(poolAddress, bin.binId, bin.price);
      }

      function cachedBinPrice(poolAddress: string, binId: number): string | null {
        return binPriceCache.get(poolAddress)?.get(binId) ?? null;
      }

      // BR19b: short-lived active-bin slice memo. Populated by every fresh
      // 6 B readActiveSlice and by the cycle-level batched prefetch (which
      // uses a longer expiry spanning the scan cycle). `fresh: true` bypasses
      // it for the post-window torn-snapshot verification read.
      const activeSliceMemo = new Map<
        string,
        { readonly activeId: number; readonly binStep: number; readonly expiresAt: number }
      >();
      const prefetchActiveSliceTtlMs = Math.max(ACTIVE_BIN_MEMO_TTL_MS, binsAroundMemoTtlMs);

      function writeActiveSliceMemo(
        poolAddress: string,
        slice: { readonly activeId: number; readonly binStep: number },
        ttlMs: number,
      ): void {
        const now = Date.now();
        for (const [key, entry] of activeSliceMemo) {
          if (entry.expiresAt <= now) activeSliceMemo.delete(key);
        }
        activeSliceMemo.set(poolAddress, {
          activeId: slice.activeId,
          binStep: slice.binStep,
          expiresAt: now + Math.max(0, ttlMs),
        });
        trimOldestCacheEntries(activeSliceMemo, 2000);
      }

      function cachedActiveSlice(
        poolAddress: string,
      ): { readonly activeId: number; readonly binStep: number } | null {
        const entry = activeSliceMemo.get(poolAddress);
        if (entry === undefined) return null;
        if (entry.expiresAt <= Date.now()) {
          activeSliceMemo.delete(poolAddress);
          return null;
        }
        return { activeId: entry.activeId, binStep: entry.binStep };
      }

      // ─── Sliced hot reads (BR4) ────────────────────────────────────────────
      // getActiveBin/getBinsAroundActiveBin via 6 B + slot-sized slices
      // instead of full accounts (see bin-layout.ts). Any anomaly (short
      // read, missing array, binStep drift vs the cached client) returns
      // null and the caller falls back to the SDK path unchanged.
      function fetchSlicedActiveBin(
        poolAddress: string,
        dlmm: MeteoraDlmmClient,
      ): Effect.Effect<{ binId: number; price: string; pricePerToken: string } | null, Error> {
        return Effect.gen(function* () {
          const poolPk = new PublicKey(poolAddress);
          const active = yield* readActiveSlice(poolPk);
          if (active === null || active.binStep !== Number(dlmm.lbPair.binStep)) return null;
          const decimalsX = dlmm.tokenX.mint.decimals;
          const decimalsY = dlmm.tokenY.mint.decimals;
          // BR19a: immutable bin-price fast path. An activeId already observed
          // in a sliced slot or ±20-bin window read needs NO second 144 B
          // fetchSlicedBinSlot RPC — the bin price is immutable for that binId.
          const cachedPrice = cachedBinPrice(poolAddress, active.activeId);
          if (cachedPrice !== null) {
            const cachedNum = Number(cachedPrice);
            if (Number.isFinite(cachedNum) && cachedNum > 0) {
              return {
                binId: active.activeId,
                price: cachedPrice,
                pricePerToken: pricePerTokenString(cachedNum, decimalsX, decimalsY),
              };
            }
          }
          const slot = yield* fetchSlicedBinSlot(
            poolPk,
            poolAddress,
            active.activeId,
            active.activeId,
          );
          if (slot === null) return null;
          // No consistency re-read (RPC dedup): the returned pair cannot be
          // torn. The slot is fetched for the FIXED id read above, and a
          // bin's priceU128 is immutable for that binId (set when the bin
          // array is initialized; swaps move amounts/supply, never price),
          // so (activeId, slot.price) always describe the same bin. A
          // re-read would only prove currency at return time — freshness
          // the 3s memo already bounds more loosely (a hit may serve a
          // pair up to TTL old). Worst case added here: the pair is stale
          // by the slot-read duration (one RPC round-trip), still inside
          // that same TTL bound. Compare fetchSlicedBinsAround, where
          // reserves ARE mutable and the verify re-read stays load-bearing.
          const price = u128PriceToDecimalString(slot.priceU128);
          const priceNum = Number(price);
          if (!Number.isFinite(priceNum) || priceNum <= 0) return null;
          cacheBinPrice(poolAddress, active.activeId, price);
          return {
            binId: active.activeId,
            price,
            pricePerToken: pricePerTokenString(priceNum, decimalsX, decimalsY),
          };
        });
      }

      /**
       * Fresh (activeId, binStep) via the 6 B lbPair slice. Length-validated:
       * a provider that ignores dataSlice returns the full account, whose
       * bytes would decode as garbage at these offsets — treat any length
       * mismatch as anomalous (caller falls back to the SDK read).
       */
      function fetchActiveSliceRpc(
        poolPk: PublicKey,
      ): Effect.Effect<{ activeId: number; binStep: number } | null, Error> {
        return Effect.gen(function* () {
          const lbInfo = yield* rpcCall((conn) =>
            conn.getAccountInfo(poolPk, {
              dataSlice: { ...LB_PAIR_ACTIVE_SLICE },
            }),
          );
          if (lbInfo === null) return null;
          // SAFETY: base64+sliced reads return Buffer data at runtime
          // (verified live); slicedBytes also handles the tuple shape.
          const bytes = slicedBytes(lbInfo.data as Buffer);
          if (bytes.length !== LB_PAIR_ACTIVE_SLICE.length) return null;
          return decodeActiveSlice(bytes);
        });
      }

      function readActiveSlice(
        poolPk: PublicKey,
        opts?: { readonly fresh?: boolean; readonly ttlMs?: number },
      ): Effect.Effect<{ activeId: number; binStep: number } | null, Error> {
        return Effect.gen(function* () {
          const key = poolPk.toBase58();
          if (opts?.fresh !== true) {
            const cached = cachedActiveSlice(key);
            if (cached !== null) return cached;
          }
          const slice = yield* fetchActiveSliceRpc(poolPk);
          if (slice !== null) {
            writeActiveSliceMemo(key, slice, opts?.ttlMs ?? ACTIVE_BIN_MEMO_TTL_MS);
          }
          return slice;
        });
      }

      /** One bin slot via a 144 B slice; null when the array account is absent/short. */
      function fetchSlicedBinSlot(
        poolPk: PublicKey,
        poolAddress: string,
        arrayBinId: number,
        targetBinId: number,
      ): Effect.Effect<BinSlot | null, Error> {
        return Effect.gen(function* () {
          const arrayIndex = binArrayIndexFor(arrayBinId);
          const slot = slotIndexFor(targetBinId, arrayIndex);
          const pda = deriveBinArrayPda(poolPk, arrayIndex);
          const info = yield* rpcCall((conn) =>
            conn.getAccountInfo(pda, {
              dataSlice: {
                offset: BIN_ARRAY_BINS_OFFSET + slot * BIN_SLOT_SIZE,
                length: BIN_SLOT_SIZE,
              },
            }),
          );
          if (info === null) return null;
          // SAFETY: same base64+slice runtime shape as readActiveSlice.
          // Length-validated: a full-account response (provider ignored the
          // slice) must never be decoded as a slot.
          const bytes = slicedBytes(info.data as Buffer);
          if (bytes.length !== BIN_SLOT_SIZE) return null;
          const decoded = decodeBinSlot(bytes);
          if (decoded !== null) {
            cacheBinPrice(poolAddress, targetBinId, u128PriceToDecimalString(decoded.priceU128));
          }
          return decoded;
        });
      }

      function decodeSlicedArrayWindowBytes(
        bytes: Uint8Array | null,
        window: ArraySliceWindow,
        activeId: number,
        decimalsX: number,
        decimalsY: number,
      ): MeteoraDlmmBinsAround["bins"] | null {
        if (bytes !== null && bytes.length !== window.length) return null;
        const slotCount = window.length / BIN_SLOT_SIZE;
        const bins: MeteoraDlmmBinsAround["bins"] = [];
        for (let s = 0; s < slotCount; s += 1) {
          const binId = window.startBinId + s;
          if (bytes === null) {
            if (binId === activeId) return null;
            bins.push({ binId, price: "", xAmount: 0n, yAmount: 0n, supply: 0n });
            continue;
          }
          const slot = decodeBinSlot(bytes.subarray(s * BIN_SLOT_SIZE, (s + 1) * BIN_SLOT_SIZE));
          if (slot === null) return null;
          const price = u128PriceToDecimalString(slot.priceU128);
          bins.push({
            binId,
            price,
            // Every bin carries its scaled price so the bins/active memo
            // never retains a stale/empty pricePerToken (BR4 review High).
            pricePerToken: pricePerTokenString(Number(price), decimalsX, decimalsY),
            xAmount: slot.xAmount,
            yAmount: slot.yAmount,
            supply: slot.supply,
          });
        }
        return bins;
      }

      /**
       * One array window via a single slice. Null account = zero-fill
       * (uninitialized array) UNLESS the window contains the active bin —
       * then the read is anomalous and the caller falls back. Length-
       * validated against the requested window (see readActiveSlice).
       */
      function fetchSlicedArrayWindow(
        poolPk: PublicKey,
        window: ArraySliceWindow,
        activeId: number,
        decimalsX: number,
        decimalsY: number,
      ): Effect.Effect<MeteoraDlmmBinsAround["bins"] | null, Error> {
        return Effect.gen(function* () {
          const pda = deriveBinArrayPda(poolPk, window.arrayIndex);
          const info = yield* rpcCall((conn) =>
            conn.getAccountInfo(pda, {
              dataSlice: { offset: window.offset, length: window.length },
            }),
          );
          // SAFETY: same base64+slice runtime shape as readActiveSlice;
          // validated below before any slot decode.
          const bytes = info === null ? null : slicedBytes(info.data as Buffer);
          const bins = decodeSlicedArrayWindowBytes(bytes, window, activeId, decimalsX, decimalsY);
          if (bins === null) return null;
          cacheBinPrices(poolPk.toBase58(), bins);
          return bins;
        });
      }

      interface SlicedAccountQuery {
        readonly pubkey: PublicKey;
        readonly offset: number;
        readonly length: number;
      }

      interface RpcAccountSliceConfig {
        readonly encoding: "base64";
        readonly commitment: "confirmed";
        readonly dataSlice: { readonly offset: number; readonly length: number };
      }

      interface RpcBatchAccountRequest {
        readonly methodName: "getAccountInfo";
        readonly args: readonly [string, RpcAccountSliceConfig];
      }

      /** web3 Connection's internal JSON-RPC batch hook (1.99 runtime). */
      interface ConnectionWithRpcBatch {
        readonly _rpcBatchRequest?: (
          requests: ReadonlyArray<RpcBatchAccountRequest>,
        ) => Promise<JsonValue>;
      }

      function decodeRawBatchAccountData(data: JsonValue | undefined): Uint8Array | null {
        if (Array.isArray(data)) {
          const encoded = data[0];
          const encoding = data[1];
          if (!isStringValue(encoded)) return null;
          if (encoding !== undefined && encoding !== "base64") return null;
          return Buffer.from(encoded, "base64");
        }
        if (isStringValue(data)) return Buffer.from(data, "base64");
        return null;
      }

      function parseRpcBatchAccountValue(
        entry: JsonValue | undefined,
        expectedLength: number,
      ): Uint8Array | null {
        if (!isObject(entry)) throw new Error("RPC batch entry missing");
        const error = entry["error"];
        if (error !== undefined && error !== null) {
          throw new Error(`RPC batch error: ${JSON.stringify(error)}`);
        }
        const result = entry["result"];
        if (!isObject(result)) throw new Error("RPC batch result missing");
        const value = result["value"];
        if (value === null) return null;
        if (!isObject(value)) throw new Error("RPC batch account value missing");
        const bytes = decodeRawBatchAccountData(value["data"]);
        if (bytes === null || bytes.length !== expectedLength) {
          throw new Error("RPC batch account slice invalid");
        }
        return bytes;
      }

      function buildAccountSliceBatchRequests(
        queries: ReadonlyArray<SlicedAccountQuery>,
      ): ReadonlyArray<RpcBatchAccountRequest> {
        return queries.map((query) => ({
          methodName: "getAccountInfo",
          args: [
            query.pubkey.toBase58(),
            {
              encoding: "base64",
              commitment: "confirmed",
              dataSlice: { offset: query.offset, length: query.length },
            },
          ],
        }));
      }

      function parseBatchAccountSliceResponses(
        raw: JsonValue,
        queries: ReadonlyArray<SlicedAccountQuery>,
      ): ReadonlyArray<Uint8Array | null> {
        if (!Array.isArray(raw) || raw.length !== queries.length) {
          throw new Error("RPC batch response shape mismatch");
        }
        return queries.map((query, index) => parseRpcBatchAccountValue(raw[index], query.length));
      }

      async function fetchAccountSliceBatchFallback(
        conn: Connection,
        queries: ReadonlyArray<SlicedAccountQuery>,
      ): Promise<ReadonlyArray<Uint8Array | null>> {
        const infos = await Promise.all(
          queries.map((query) =>
            conn.getAccountInfo(query.pubkey, {
              dataSlice: { offset: query.offset, length: query.length },
            }),
          ),
        );
        return infos.map((info, index) => {
          const query = queries[index]!;
          if (info === null) return null;
          // SAFETY: base64+sliced reads return Buffer data at runtime
          // (verified live); slicedBytes also handles the tuple shape.
          const bytes = slicedBytes(info.data as Buffer);
          if (bytes.length !== query.length) {
            throw new Error("RPC account slice invalid");
          }
          return bytes;
        });
      }

      /**
       * BR21: fetch multiple account slices in ONE JSON-RPC batch (web3's
       * internal Connection._rpcBatchRequest) so a ±20 bin window spanning
       * two bin arrays pays one HTTP/RPC call instead of two sequential
       * getAccountInfo calls. Throws on any transport/shape/length error so
       * the caller falls back to the existing individual fetches.
       */
      function fetchSlicedAccountBatch(
        queries: ReadonlyArray<SlicedAccountQuery>,
      ): Effect.Effect<ReadonlyArray<Uint8Array | null>, Error> {
        return rpcCall(async (conn) => {
          // SAFETY: web3.js 1.99 Connection exposes `_rpcBatchRequest` at
          // runtime; the undefined guard below handles builds without it.
          const batchConn = conn as Connection & ConnectionWithRpcBatch;
          const batchRequest = batchConn._rpcBatchRequest;
          if (batchRequest === undefined) {
            return fetchAccountSliceBatchFallback(conn, queries);
          }
          const raw = await batchRequest.call(batchConn, buildAccountSliceBatchRequests(queries));
          return parseBatchAccountSliceResponses(raw, queries);
        });
      }

      function freshActiveBinMemoId(poolAddress: string): number | null {
        const memo = activeBinMemo.get(poolAddress);
        if (memo === undefined) return null;
        if (Date.now() - memo.fetchedAt >= ACTIVE_BIN_MEMO_TTL_MS) return null;
        return memo.binId;
      }

      function fetchSlicedBinsAround(
        poolAddress: string,
        dlmm: MeteoraDlmmClient,
        halfRange: number,
      ): Effect.Effect<MeteoraDlmmBinsAround | null, Error> {
        return Effect.gen(function* () {
          const poolPk = new PublicKey(poolAddress);
          const expectedBinStep = Number(dlmm.lbPair.binStep);
          // BR21: a fresh activeId already memoized this cycle (e.g. the
          // getPoolState read immediately before getBinArray) skips the
          // redundant pre-window active slice. The post-window verify below
          // ALWAYS reads fresh from chain so torn windows are still caught.
          const freshActiveId = freshActiveBinMemoId(poolAddress);
          let active: { readonly activeId: number; readonly binStep: number } | null;
          if (freshActiveId !== null) {
            active = { activeId: freshActiveId, binStep: expectedBinStep };
          } else {
            active = yield* readActiveSlice(poolPk);
          }
          if (active === null || active.binStep !== expectedBinStep) return null;
          // Bounded 2-attempt fetch. Consistency: the active bin must not
          // have moved across the window reads (separate rpcCalls may span
          // slots/endpoints) — mixed snapshots would mark reserves known
          // from two different chain states. The verify slice proves that
          // for the attempt that returns; on mismatch it also yields the
          // NEW active id, so the one retry re-reads windows around it
          // without paying a fresh initial slice. A second mismatch (or a
          // null/short verify) returns null and the caller takes the SDK
          // fallback exactly as before — torn reads are never served.
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const bins = yield* fetchSlicedBinsWindow(
              poolPk,
              active.activeId,
              halfRange,
              dlmm.tokenX.mint.decimals,
              dlmm.tokenY.mint.decimals,
            );
            if (bins === null) return null;
            const verify = yield* readActiveSlice(poolPk, { fresh: true });
            if (verify === null || verify.binStep !== expectedBinStep) return null;
            if (verify.activeId === active.activeId) {
              return { activeBin: active.activeId, bins };
            }
            active = verify;
          }
          return null;
        });
      }

      /** One ±halfRange window sweep around `activeId`; null on any anomalous slice. */
      function fetchSlicedBinsWindow(
        poolPk: PublicKey,
        activeId: number,
        halfRange: number,
        decimalsX: number,
        decimalsY: number,
      ): Effect.Effect<MeteoraDlmmBinsAround["bins"] | null, Error> {
        return Effect.gen(function* () {
          const lo = activeId - halfRange;
          const hi = activeId + halfRange;
          const windows: ArraySliceWindow[] = [];
          for (
            let arrayIndex = binArrayIndexFor(lo);
            arrayIndex <= binArrayIndexFor(hi);
            arrayIndex += 1
          ) {
            const window = sliceWindowForArray(lo, hi, arrayIndex);
            if (window !== null) windows.push(window);
          }
          // BR21: a ±20-bin window crossing a bin-array boundary spans two
          // windows with different dataSlices, so fetch both in one JSON-RPC
          // batch (single HTTP/RPC call) and fall back to the individual
          // getAccountInfo loop if the batch fails for any reason.
          if (windows.length > 1) {
            const queries: SlicedAccountQuery[] = windows.map((window) => ({
              pubkey: deriveBinArrayPda(poolPk, window.arrayIndex),
              offset: window.offset,
              length: window.length,
            }));
            const batchedBytes = yield* fetchSlicedAccountBatch(queries).pipe(
              Effect.catch(() => Effect.succeed(null)),
            );
            if (batchedBytes !== null) {
              const allBins: MeteoraDlmmBinsAround["bins"] = [];
              for (let index = 0; index < windows.length; index += 1) {
                const window = windows[index]!;
                const windowBins = decodeSlicedArrayWindowBytes(
                  batchedBytes[index] ?? null,
                  window,
                  activeId,
                  decimalsX,
                  decimalsY,
                );
                if (windowBins === null) return null;
                allBins.push(...windowBins);
              }
              cacheBinPrices(poolPk.toBase58(), allBins);
              return allBins;
            }
          }
          const bins: MeteoraDlmmBinsAround["bins"] = [];
          for (const window of windows) {
            const windowBins = yield* fetchSlicedArrayWindow(
              poolPk,
              window,
              activeId,
              decimalsX,
              decimalsY,
            );
            if (windowBins === null) return null;
            bins.push(...windowBins);
          }
          return bins;
        });
      }

      /**
       * Generation guard (BR4 review): a slow in-flight read must never
       * overwrite a memo entry written by a NEWER snapshot that started
       * after it. `startedAt` is the reader's fetch-start stamp; entries
       * stamped later win regardless of completion order.
       */
      function setActiveBinMemoIfNewer(
        poolAddress: string,
        startedAt: number,
        entry: ActiveBinMemo,
      ): void {
        const existing = activeBinMemo.get(poolAddress);
        if (existing !== undefined && existing.fetchedAt > startedAt) return;
        activeBinMemo.set(poolAddress, entry);
        trimOldestCacheEntries(activeBinMemo, 2000);
      }

      function memoizedActiveBin(
        poolAddress: string,
        dlmm: MeteoraDlmmClient,
      ): Effect.Effect<{ binId: number; price: string; pricePerToken: string }, Error> {
        return Effect.gen(function* () {
          const startedAt = Date.now();
          pruneActiveBinMemo();
          const memo = activeBinMemo.get(poolAddress);
          if (memo && Date.now() - memo.fetchedAt < ACTIVE_BIN_MEMO_TTL_MS) {
            return { binId: memo.binId, price: memo.price, pricePerToken: memo.pricePerToken };
          }
          const sliced = yield* fetchSlicedActiveBin(poolAddress, dlmm).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          if (sliced !== null) {
            setActiveBinMemoIfNewer(poolAddress, startedAt, {
              binId: sliced.binId,
              price: sliced.price,
              pricePerToken: sliced.pricePerToken,
              fetchedAt: Date.now(),
            });
            return sliced;
          }
          // Sliced read anomalous/unavailable — SDK fallback (full-account
          // reads). Warned so fallback rate is observable via the meter/logs.
          logger.warn("Sliced active-bin read unavailable — SDK fallback", {
            pool: poolAddress,
          });
          const activeBin = yield* paceAnyRpc().pipe(
            Effect.andThen(Effect.tryPromise(() => dlmm.getActiveBin())),
          );
          setActiveBinMemoIfNewer(poolAddress, startedAt, {
            binId: activeBin.binId,
            price: activeBin.price,
            pricePerToken: activeBin.pricePerToken ?? activeBin.price,
            fetchedAt: Date.now(),
          });
          return {
            binId: activeBin.binId,
            price: activeBin.price,
            pricePerToken: activeBin.pricePerToken ?? activeBin.price,
          };
        });
      }

      function memoizedBinsAround(
        poolAddress: string,
        dlmm: MeteoraDlmmClient,
        halfRange: number,
      ): Effect.Effect<MeteoraDlmmBinsAround, Error> {
        return Effect.gen(function* () {
          const startedAt = Date.now();
          const cacheKey = binsAroundMemoKey(poolAddress, halfRange);
          pruneBinsAroundMemo(startedAt);
          const cached = binsAroundMemo.get(cacheKey);
          if (
            cached !== undefined &&
            cached.halfRange === halfRange &&
            startedAt - cached.fetchedAt < binsAroundMemoTtlMs
          ) {
            return cached.bins;
          }
          const startedGeneration = binsAroundMemoGeneration;
          const slicedBins = yield* fetchSlicedBinsAround(poolAddress, dlmm, halfRange).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          if (slicedBins !== null) {
            recordBinsAroundMemo(poolAddress, halfRange, slicedBins, startedAt, startedGeneration);
            // Only a FRESH bins snapshot may refresh the short active-bin
            // memo; a long-TTL cache hit must not serve a stale active id to
            // a subsequent getPoolState within the 3s window. A read that
            // started before a mutation invalidation must not repopulate it.
            if (startedGeneration === binsAroundMemoGeneration) {
              setActiveBinMemoIfNewer(
                poolAddress,
                startedAt,
                buildActiveBinMemoFromBins(slicedBins, activeBinMemo.get(poolAddress)),
              );
            }
            return slicedBins;
          }
          // Sliced read anomalous/unavailable — SDK fallback (see above).
          logger.warn("Sliced bins-around read unavailable — SDK fallback", {
            pool: poolAddress,
            halfRange,
          });
          const bins = yield* paceAnyRpc().pipe(
            Effect.andThen(
              Effect.tryPromise(() => dlmm.getBinsAroundActiveBin(halfRange, halfRange)),
            ),
          );
          recordBinsAroundMemo(poolAddress, halfRange, bins, startedAt, startedGeneration);
          if (startedGeneration === binsAroundMemoGeneration) {
            setActiveBinMemoIfNewer(
              poolAddress,
              startedAt,
              buildActiveBinMemoFromBins(bins, activeBinMemo.get(poolAddress)),
            );
          }
          return bins;
        });
      }

      // ─── BR23: sliced position-mark reads ──────────────────────────────────
      // getPositionValueUsd only needs the position's bin liquidity shares,
      // range, and covering bin reserves — not the SDK's full ~8 KB position
      // account (plus extended data), clock account, and full 10 KB bin
      // arrays. Fetch the minimal slices, reuse the pool's fresh ±20 cached
      // bin window when it covers the position, and otherwise fetch only the
      // minimal covering array slices. Any anomaly returns null so the caller
      // falls back to the full SDK read.
      interface MarkBinAmounts {
        readonly xAmount: bigint;
        readonly yAmount: bigint;
        readonly supply: bigint;
      }

      function cachedPoolMarkBins(poolAddress: string): Map<number, MarkBinAmounts> {
        const bins = new Map<number, MarkBinAmounts>();
        const now = Date.now();
        pruneBinsAroundMemo(now);
        const prefix = `${poolAddress}|`;
        for (const [key, entry] of binsAroundMemo) {
          if (!key.startsWith(prefix)) continue;
          if (now - entry.fetchedAt >= binsAroundMemoTtlMs) continue;
          for (const bin of entry.bins.bins) {
            bins.set(bin.binId, {
              xAmount: BigInt(bin.xAmount.toString()),
              yAmount: BigInt(bin.yAmount.toString()),
              supply: BigInt(bin.supply.toString()),
            });
          }
        }
        return bins;
      }

      function fetchPositionMarkSlices(
        poolAddress: string,
        positionPubKey: string,
      ): Effect.Effect<{ readonly totalX: bigint; readonly totalY: bigint } | null, Error> {
        // oxlint-disable-next-line complexity -- slice validation and bin-window coverage loop.
        return Effect.gen(function* () {
          const poolPk = new PublicKey(poolAddress);
          const positionPk = new PublicKey(positionPubKey);
          const headInfo = yield* rpcCall((conn) =>
            conn.getAccountInfo(positionPk, { dataSlice: { ...POSITION_SHARES_SLICE } }),
          );
          if (headInfo === null) return null;
          // SAFETY: base64+sliced reads return Buffer data at runtime (verified
          // live); slicedBytes also handles the [b64,enc] tuple shape.
          const headBytes = slicedBytes(headInfo.data as Buffer);
          if (headBytes.length !== POSITION_SHARES_SLICE.length) return null;
          if (!headInfo.owner.equals(DLMM_PROGRAM_ID)) return null;
          const tailInfo = yield* rpcCall((conn) =>
            conn.getAccountInfo(positionPk, { dataSlice: { ...POSITION_TAIL_SLICE } }),
          );
          if (tailInfo === null) return null;
          // SAFETY: same base64+sliced runtime shape as headInfo above.
          const tailBytes = slicedBytes(tailInfo.data as Buffer);
          if (tailBytes.length !== POSITION_TAIL_SLICE.length) return null;
          if (!tailInfo.owner.equals(DLMM_PROGRAM_ID)) return null;
          const decoded = decodePositionMarkSlices(headBytes, tailBytes);
          if (decoded === null || !decoded.lbPair.equals(poolPk)) return null;

          const bins = cachedPoolMarkBins(poolAddress);
          const missingByArray = new Map<number, { min: number; max: number }>();
          const width = decoded.upperBinId - decoded.lowerBinId + 1;
          for (let index = 0; index < width; index += 1) {
            const share = decoded.liquidityShares[index] ?? 0n;
            if (share === 0n) continue;
            const binId = decoded.lowerBinId + index;
            if (bins.has(binId)) continue;
            const arrayIndex = binArrayIndexFor(binId);
            const existing = missingByArray.get(arrayIndex);
            if (existing === undefined) {
              missingByArray.set(arrayIndex, { min: binId, max: binId });
            } else {
              existing.min = Math.min(existing.min, binId);
              existing.max = Math.max(existing.max, binId);
            }
          }
          const orderedArrays = [...missingByArray.entries()].sort((a, b) => a[0] - b[0]);
          for (const [arrayIndex, range] of orderedArrays) {
            const window = sliceWindowForArray(range.min, range.max, arrayIndex);
            if (window === null) return null;
            const pda = deriveBinArrayPda(poolPk, arrayIndex);
            const info = yield* rpcCall((conn) =>
              conn.getAccountInfo(pda, {
                dataSlice: { offset: window.offset, length: window.length },
              }),
            );
            if (info === null) return null;
            // SAFETY: same base64+sliced runtime shape as headInfo above.
            const bytes = slicedBytes(info.data as Buffer);
            if (bytes.length !== window.length) return null;
            const slots = window.length / BIN_SLOT_SIZE;
            for (let slotIndex = 0; slotIndex < slots; slotIndex += 1) {
              const slotBytes = bytes.subarray(
                slotIndex * BIN_SLOT_SIZE,
                (slotIndex + 1) * BIN_SLOT_SIZE,
              );
              const slot = decodeBinSlot(slotBytes);
              if (slot === null) return null;
              bins.set(window.startBinId + slotIndex, {
                xAmount: slot.xAmount,
                yAmount: slot.yAmount,
                supply: slot.supply,
              });
            }
          }

          const totals = computePositionBinTotals({
            lowerBinId: decoded.lowerBinId,
            upperBinId: decoded.upperBinId,
            liquidityShares: decoded.liquidityShares,
            bins,
          });
          if (totals === null) return null;
          return { totalX: totals.totalX, totalY: totals.totalY };
        });
      }

      const PREFETCH_ACTIVE_SLICE_CHUNK_SIZE = 100;

      function canonicalPoolAddresses(poolAddresses: readonly string[]): string[] {
        const unique: string[] = [];
        const seen = new Set<string>();
        for (const address of poolAddresses) {
          try {
            const canonical = new PublicKey(address).toBase58();
            if (seen.has(canonical)) continue;
            seen.add(canonical);
            unique.push(canonical);
          } catch {
            // Ignore malformed addresses — prefetch is advisory/fail-open.
          }
        }
        return unique;
      }

      function decodePrefetchedActiveSlice(
        info: AccountInfo<Buffer> | null | undefined,
      ): { activeId: number; binStep: number } | null {
        if (info === null || info === undefined) return null;
        // SAFETY: base64+sliced reads return Buffer data at runtime (verified
        // live); slicedBytes also handles the tuple shape.
        const bytes = slicedBytes(info.data as Buffer);
        if (bytes.length !== LB_PAIR_ACTIVE_SLICE.length) return null;
        return decodeActiveSlice(bytes);
      }

      function applyPrefetchedActiveSliceChunk(
        chunk: ReadonlyArray<string>,
        infos: ReadonlyArray<AccountInfo<Buffer> | null> | null,
      ): string[] {
        if (infos === null || infos.length !== chunk.length) return [...chunk];
        const fallback: string[] = [];
        for (let index = 0; index < chunk.length; index += 1) {
          const address = chunk[index]!;
          const decoded = decodePrefetchedActiveSlice(infos[index]);
          if (decoded === null) {
            fallback.push(address);
          } else {
            writeActiveSliceMemo(address, decoded, prefetchActiveSliceTtlMs);
          }
        }
        return fallback;
      }

      /**
       * BR19b: warm the 6 B active-bin slice memo for the whole scan set with
       * one getMultipleAccounts call per ≤100 pools (instead of one
       * getAccountInfo per pool). Fail-open: batch errors/missing entries
       * fall back to individual readActiveSlice reads; neither can fail the
       * cycle. The prefetched entries use a longer expiry so every pool in
       * the sequential scan cycle is served by the batch.
       */
      function prefetchActiveSlices(poolAddresses: readonly string[]): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const unique = canonicalPoolAddresses(poolAddresses);
          if (unique.length === 0) return;
          // A fresh cycle prefetch is authoritative for this cycle's activeId:
          // drop the previous cycle's short-TTL price/slice memos first so a
          // stale active bin can never win if this prefetch is called within
          // the 3s memo window. The immutable bin-price cache is kept.
          for (const address of unique) {
            activeBinMemo.delete(address);
            activeSliceMemo.delete(address);
          }
          for (let offset = 0; offset < unique.length; offset += PREFETCH_ACTIVE_SLICE_CHUNK_SIZE) {
            const chunk = unique.slice(offset, offset + PREFETCH_ACTIVE_SLICE_CHUNK_SIZE);
            const pubkeys = chunk.map((address) => new PublicKey(address));
            const infos = yield* rpcCall((conn) =>
              conn.getMultipleAccountsInfo(pubkeys, {
                dataSlice: { ...LB_PAIR_ACTIVE_SLICE },
              }),
            ).pipe(
              Effect.catch((err) => {
                logger.warn("Active-bin slice prefetch failed — falling back to per-pool reads", {
                  pools: chunk.length,
                  error: err instanceof Error ? err.message : String(err),
                });
                return Effect.succeed(null);
              }),
            );
            const fallback = applyPrefetchedActiveSliceChunk(chunk, infos);
            for (const address of fallback) {
              yield* readActiveSlice(new PublicKey(address), {
                fresh: true,
                ttlMs: prefetchActiveSliceTtlMs,
              }).pipe(Effect.catch(() => Effect.succeed(null)));
            }
          }
        }).pipe(Effect.catch(() => Effect.void));
      }

      function cacheMintAuthorities(
        mintAddress: string,
        entry: MintAuthoritiesResult,
      ): MintAuthoritiesResult {
        mintAuthoritiesCache.set(mintAddress, { ...entry, fetchedAt: Date.now() });
        trimOldestCacheEntries(mintAuthoritiesCache, MAX_MINT_AUTHORITIES_CACHE_ENTRIES);
        return entry;
      }

      function getMintAuthorities(
        mintAddress: string,
      ): Effect.Effect<MintAuthoritiesResult, Error> {
        return Effect.gen(function* () {
          const cached = mintAuthoritiesCache.get(mintAddress);
          if (cached && Date.now() - cached.fetchedAt < MINT_AUTHORITIES_CACHE_TTL_MS) {
            return {
              mintAuthority: cached.mintAuthority,
              freezeAuthority: cached.freezeAuthority,
              transferFeeEnabled: cached.transferFeeEnabled,
              tokenProgram: cached.tokenProgram,
              token2022Safe: cached.token2022Safe,
              token2022RejectReasons: cached.token2022RejectReasons,
              token2022Extensions: cached.token2022Extensions,
            };
          }
          const mintPubkey = yield* Effect.try({
            try: () => new PublicKey(mintAddress),
            catch: (cause) => new Error(`Invalid mint address ${mintAddress}`, { cause }),
          });
          // Raw full-account read: Token-2022 extensions (TLV) live past the
          // 82-byte base header and MUST be decoded deterministically from raw
          // bytes (never trusted from a summarized jsonParsed payload).
          const infos = yield* rpcCall((conn) => conn.getMultipleAccountsInfo([mintPubkey]));
          const info = infos.length === 1 ? infos[0] : null;
          if (info === null || info === undefined) {
            return yield* Effect.fail(
              new Error(`Mint account ${mintAddress} returned incomplete authority data`),
            );
          }
          // SAFETY: base64 RPC account data returns Buffer at runtime (verified live); slicedBytes also handles the [b64,enc] tuple shape.
          const bytes = slicedBytes(info.data as Buffer);
          const screen = screenToken2022Mint({
            owner: info.owner,
            data: bytes,
            mintAddress: mintPubkey,
            options: { allowTransferFeeTokens: config.allowTransferFeeTokens === true },
          });
          if (!screen.decodable) {
            return yield* Effect.fail(
              new Error(
                `Mint account ${mintAddress} raw safety decode failed: ${screen.rejectReasons.join("; ")}`,
              ),
            );
          }
          return cacheMintAuthorities(mintAddress, {
            mintAuthority: screen.mintAuthority,
            freezeAuthority: screen.freezeAuthority,
            transferFeeEnabled: screen.transferFeeEnabled,
            tokenProgram: screen.program === "token-2022" ? "token-2022" : "token",
            token2022Safe: screen.safe,
            token2022RejectReasons: screen.rejectReasons,
            token2022Extensions: screen.extensions,
          });
        });
      }

      // readHeliusPrice lives at module scope (shared price validator).

      type HeliusAssetCachePair = readonly [
        Effect.Effect<HeliusAssetResponse, Error>,
        Effect.Effect<void>,
      ];
      const heliusAssetCacheEntries = new Map<string, HeliusAssetCachePair>();
      function loadHeliusAsset(mint: string): Effect.Effect<HeliusAssetResponse, Error> {
        const url = `https://mainnet.helius-rpc.com/?api-key=${config.heliusApiKey}`;
        const assetRequest = Effect.gen(function* () {
          const res = yield* Effect.tryPromise({
            try: () =>
              fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: "get-asset",
                  method: "getAsset",
                  params: { id: mint },
                }),
                signal: AbortSignal.timeout(10_000),
              }),
            // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
            catch: (cause) => cause as Error,
          });
          if (!res.ok) {
            return yield* Effect.fail(
              Object.assign(new Error(`Helius getAsset returned HTTP ${res.status}`), {
                code: res.status,
                headers: res.headers,
              }),
            );
          }
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          const json = (yield* Effect.tryPromise(() => res.json())) as HeliusAssetResponse;
          if (json.error) {
            return yield* Effect.fail(
              Object.assign(new Error(json.error.message ?? "Helius getAsset failed"), {
                code: json.error.code ?? -32005,
              }),
            );
          }
          return json;
        });
        return paceHeliusRequest().pipe(
          Effect.andThen(retryEffectWithBackoff(withRpcTimeout(assetRequest), RPC_RETRY_OPTIONS)),
        );
      }

      function fetchHeliusAssetCached(mint: string): HeliusAssetCachePair {
        const existing = heliusAssetCacheEntries.get(mint);
        if (existing) return existing;
        const entry = Effect.runSync(
          Effect.cachedInvalidateWithTTL(loadHeliusAsset(mint), HELIUS_ASSET_CACHE_TTL_MS),
        );
        heliusAssetCacheEntries.set(mint, entry);
        trimOldestCacheEntries(heliusAssetCacheEntries, 2000);
        return entry;
      }

      function fetchHeliusAsset(mint: string): Effect.Effect<HeliusAssetResponse | null, Error> {
        // HeliusDAS switch: skip the keyed getAsset entirely when the operator
        // disabled it (an exhausted free-tier key returns 429 and the exponential
        // backoff stalls cycles). The keyless standard RPC path still resolves
        // decimals for the vast majority of SPL mints, so this only loses the
        // last-resort DAS edge.
        if (!config.heliusApiKey || (config.heliusDasDisabled ?? false))
          return Effect.succeed(null);
        return Effect.gen(function* () {
          const [cached, invalidate] = fetchHeliusAssetCached(mint);
          return yield* cached.pipe(Effect.tapError(() => invalidate));
        });
      }

      const HELIUS_ASSET_BATCH_MAX_IDS = 1_000;

      function seedHeliusAssetCache(mint: string, asset: HeliusAssetResponse): void {
        const loader = loadHeliusAsset(mint);
        let pendingAsset: HeliusAssetResponse | undefined = asset;
        // Serve the batch-prefetched asset once, then reload through getAsset
        // on TTL expiry / invalidation.
        const assetEffect = Effect.suspend(() => {
          const seeded = pendingAsset;
          if (seeded !== undefined) {
            pendingAsset = undefined;
            return Effect.succeed(seeded);
          }
          return loader;
        });
        heliusAssetCacheEntries.set(
          mint,
          Effect.runSync(Effect.cachedInvalidateWithTTL(assetEffect, HELIUS_ASSET_CACHE_TTL_MS)),
        );
        trimOldestCacheEntries(heliusAssetCacheEntries, 2000);
      }

      function parseHeliusBatchRow<T>(row: T): HeliusAssetResult | null {
        if (row === null || !(row instanceof Object)) return null;
        // SAFETY: the object guard above establishes the DAS asset row record shape.
        return row as HeliusAssetResult;
      }

      function heliusBatchRowMint(
        row: HeliusAssetResult,
        requested: ReadonlySet<string>,
      ): string | null {
        if (Object.prototype.toString.call(row.id) !== "[object String]") return null;
        // SAFETY: the String tag check above establishes a runtime string id.
        const rowId = row.id as string;
        // Only bind rows that explicitly identify a mint from this chunk.
        return requested.has(rowId) ? rowId : null;
      }

      function requestHeliusAssetBatchChunk(
        chunk: ReadonlyArray<string>,
      ): Effect.Effect<readonly JsonValue[], Error> {
        const url = `https://mainnet.helius-rpc.com/?api-key=${config.heliusApiKey}`;
        return Effect.gen(function* () {
          const res = yield* Effect.tryPromise({
            try: () =>
              fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: "get-asset-batch",
                  method: "getAssetBatch",
                  params: { ids: chunk },
                }),
                signal: AbortSignal.timeout(10_000),
              }),
            // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
            catch: (cause) => cause as Error,
          });
          if (!res.ok) {
            return yield* Effect.fail(
              Object.assign(new Error(`Helius getAssetBatch returned HTTP ${res.status}`), {
                code: res.status,
                headers: res.headers,
              }),
            );
          }
          // SAFETY: the surrounding runtime boundary establishes the asserted DAS batch contract.
          const json = (yield* Effect.tryPromise(() => res.json())) as HeliusAssetBatchResponse;
          if (json.error) {
            return yield* Effect.fail(
              Object.assign(new Error(json.error.message ?? "Helius getAssetBatch failed"), {
                code: json.error.code ?? -32005,
              }),
            );
          }
          if (!Array.isArray(json.result)) {
            return yield* Effect.fail(
              new Error("Helius getAssetBatch returned an invalid result payload"),
            );
          }
          return json.result;
        });
      }

      function seedHeliusBatchRows(
        chunk: ReadonlyArray<string>,
        rows: ReadonlyArray<JsonValue>,
        result: Map<string, HeliusAssetResponse>,
      ): void {
        const requested = new Set(chunk);
        for (const rawRow of rows) {
          const row = parseHeliusBatchRow(rawRow);
          if (row === null) continue;
          const mint = heliusBatchRowMint(row, requested);
          if (mint === null) continue;
          const asset: HeliusAssetResponse = { result: row };
          result.set(mint, asset);
          seedHeliusAssetCache(mint, asset);
        }
      }

      /** Helius DAS `getAssetBatch`: up to 1000 mints in one request/credit. */
      function fetchHeliusAssetBatch(
        mints: ReadonlyArray<string>,
      ): Effect.Effect<ReadonlyMap<string, HeliusAssetResponse>, Error> {
        return Effect.gen(function* () {
          const result = new Map<string, HeliusAssetResponse>();
          const unique = [...new Set(mints)].filter((mint) => mint.length > 0);
          for (let offset = 0; offset < unique.length; offset += HELIUS_ASSET_BATCH_MAX_IDS) {
            const chunk = unique.slice(offset, offset + HELIUS_ASSET_BATCH_MAX_IDS);
            const rows = yield* paceHeliusRequest().pipe(
              Effect.andThen(
                retryEffectWithBackoff(
                  withRpcTimeout(requestHeliusAssetBatchChunk(chunk)),
                  RPC_RETRY_OPTIONS,
                ),
              ),
            );
            seedHeliusBatchRows(chunk, rows, result);
          }
          return result;
        });
      }

      // Known mint decimals (avoids network roundtrips for common SPL tokens).
      // If a mint is missing here and the RPC doesn't expose decimals via the
      // standard SPL Token program (or via Helius DAS getAsset), getTokenMeta
      // fails with Effect.fail, so callers must handle the error. For
      // non-Helius RPCs we use the SPL Token program (parsed account info),
      // which returns decimals for any valid SPL mint.
      const KNOWN_MINT_DECIMALS: KnownMintDecimals = new Map([
        [SOL_MINT, { symbol: "SOL", decimals: 9 }],
        [USDC_MINT, { symbol: "USDC", decimals: 6 }],
        ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", { symbol: "USDT", decimals: 6 }],
        ["7i5KKsX2weiTkry7jA4ZwSu2SmtUa4rCCi4t8U9b3bR2", { symbol: "USDS", decimals: 6 }],
        ["J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYk6U5Yf9sW", { symbol: "JitoSOL", decimals: 9 }],
        ["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", { symbol: "JUP", decimals: 6 }],
      ]);

      // parseHeliusTokenMeta lives at module scope (shared metadata parser).

      // Persist a resolved token metadata to the in-memory cache (and, best
      // effort, to SQLite so the keyed Helius lookup is not repeated after a
      // restart). Fail-open: a persistence error never fails the lookup.
      // AX-PERF: whole-map persistence is debounced to at most once per
      // 60 s. Previously EVERY newly resolved mint serialized the entire
      // cache map and rewrote the metadata row — O(N) write per mint,
      // O(N²) over a market-scan lifetime with rotating universes. The
      // cache is best-effort by design (review L5: there is no shutdown
      // flush, so mints resolved inside the debounce window persist only
      // when a later resolve triggers the next write — lost mints simply
      // re-resolve after restart; runtime correctness never depends on it).
      let lastTokenMetaPersistAt = 0;
      const TOKEN_META_PERSIST_MIN_INTERVAL_MS = 60_000;
      function persistTokenMeta(mint: string, meta: TokenMeta): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          tokenMetaCache.set(mint, { meta, fetchedAt: Date.now() });
          trimOldestCacheEntries(tokenMetaCache, 5000);
          const now = Date.now();
          if (now - lastTokenMetaPersistAt < TOKEN_META_PERSIST_MIN_INTERVAL_MS) return;
          yield* savePersistedCache(db, TOKEN_META_NAMESPACE, tokenMetaCache).pipe(
            Effect.catch(() => Effect.void),
          );
          lastTokenMetaPersistAt = Date.now();
        });
      }

      // DefiLlama's keyless coin API returns symbol + decimals + a confidence-
      // scored price in one batchable call. Prefer it over per-mint RPC and
      // keyed Helius lookups; stale/low-confidence prices are rejected by the
      // parser while immutable metadata remains usable.
      function probeDefillamaTokenMeta(mint: string): Effect.Effect<TokenMeta | null, never> {
        if (config.defillamaEnabled === false) return Effect.succeed(null);
        return Effect.gen(function* () {
          const coins = yield* Effect.tryPromise(() => fetchDefillamaCoins([mint])).pipe(
            Effect.catch(() => Effect.succeed(new Map<string, DefillamaCoinData>())),
          );
          const coin = coins.get(mint);
          if (coin?.decimals == null) return null;
          const meta: MutableTokenMeta = {
            symbol: coin.symbol ?? mint.slice(0, 4),
            decimals: coin.decimals,
          };
          attachTokenPrice(meta, coin.priceUsd ?? undefined);
          return meta;
        });
      }

      // Standard Solana RPC probe (keyless): parsed account info exposes
      // decimals for any SPL mint via the Token Program (works on mainnet-beta
      // and every other standard RPC). Decimals only — it never carries a
      // symbol, so resolution consults it only after the symbol-bearing
      // sources (DefiLlama, Helius DAS) missed and no decimals are known
      // yet. Does NOT call Helius DAS getAsset; does not persist (the
      // resolver owns persistence so a prefix symbol is never cached as a
      // definitive result).
      function probeRpcTokenMeta(mint: string): Effect.Effect<TokenMeta | null, never> {
        return Effect.gen(function* () {
          const mintPubkey = new PublicKey(mint);
          const info = yield* rpcCall((conn) => conn.getParsedAccountInfo(mintPubkey)).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          const decimals = extractRpcMintDecimals(info);
          if (decimals === null) return null;
          const meta = { symbol: mint.slice(0, 4), decimals };
          return meta;
        });
      }

      // Helius probe (last resort): DAS getAsset returns token_info.decimals
      // for any mint Helius has indexed. Only available when heliusApiKey is
      // set, and only reached when the keyless standard RPC could not resolve
      // decimals. Also carries a price the standard RPC path cannot.
      function probeHeliusTokenMeta(mint: string): Effect.Effect<TokenMeta | null, never> {
        return Effect.gen(function* () {
          const json = yield* fetchHeliusAsset(mint).pipe(Effect.catch(() => Effect.succeed(null)));
          const meta = parseHeliusTokenMeta(mint, json);
          if (meta === null) return null;
          return meta;
        });
      }

      // Resolve metadata with no usable cache entry. Symbol-bearing sources
      // (DefiLlama, then Helius DAS) are consulted BEFORE the mint-prefix
      // fallback: the standard-RPC probe exposes only decimals, so returning
      // its prefix symbol early (the old order) cached `mint.slice(0, 4)`
      // forever and the real symbol was never fetched — field bug: STONK
      // positions stored as "6GmA". A prefix result is persisted ONLY as a
      // negative result; its fresh fetchedAt suppresses re-probes for the
      // soft-refresh window (see getTokenMeta), after which a symbol that
      // became available later can still upgrade the entry. Helius stays
      // behind its existing pacing/cache (fetchHeliusAssetCached) and is
      // never called when no key is configured or DAS is disabled.
      function resolveUncachedTokenMeta(
        mint: string,
        cachedDecimals: number | undefined,
      ): Effect.Effect<TokenMeta, Error> {
        return Effect.gen(function* () {
          // Fast path: known mints (SOL, USDC, USDT, etc.) — no network.
          const known = KNOWN_MINT_DECIMALS.get(mint);
          if (known) {
            yield* persistTokenMeta(mint, known);
            return known;
          }
          const defillamaMeta = yield* probeDefillamaTokenMeta(mint);
          const defillamaReal = firstRealSymbolMeta(mint, [defillamaMeta]);
          if (defillamaReal !== null) {
            yield* persistTokenMeta(mint, defillamaReal);
            return defillamaReal;
          }
          // fetchHeliusAsset itself short-circuits to null when no key is
          // configured or DAS is disabled, so no gate is needed here. Only
          // reached when DefiLlama carried no real symbol — keyless-first.
          const heliusMeta = yield* probeHeliusTokenMeta(mint);
          const heliusReal = firstRealSymbolMeta(mint, [heliusMeta]);
          if (heliusReal !== null) {
            yield* persistTokenMeta(mint, heliusReal);
            return heliusReal;
          }
          let decimals = firstDefinedDecimals([defillamaMeta, heliusMeta], cachedDecimals);
          if (decimals === undefined) {
            const rpcMeta = yield* probeRpcTokenMeta(mint);
            decimals = rpcMeta?.decimals;
          }
          if (decimals === undefined) {
            return yield* Effect.fail(
              new Error(`Cannot resolve decimals for mint ${mint} via standard RPC or Helius`),
            );
          }
          const meta = fallbackTokenMeta(mint, decimals, [
            defillamaMeta?.priceUsd,
            heliusMeta?.priceUsd,
          ]);
          yield* persistTokenMeta(mint, meta);
          return meta;
        });
      }

      function getTokenMeta(mint: string): Effect.Effect<TokenMeta, Error> {
        return Effect.gen(function* () {
          const cachedEntry = tokenMetaCache.get(mint);
          if (cachedEntry && !isMintPrefixSymbol(cachedEntry.meta.symbol, mint)) {
            return cachedEntry.meta;
          }
          // Prefix-fallback entries are negative results: serve them only
          // inside the soft-refresh window, then re-probe so metadata that
          // became available later upgrades the symbol instead of leaving
          // the mint prefix cached (and persisted) forever.
          if (cachedEntry && !shouldRefresh(cachedEntry.fetchedAt, Date.now())) {
            return cachedEntry.meta;
          }
          return yield* resolveUncachedTokenMeta(mint, cachedEntry?.meta.decimals);
        });
      }

      // ─── Price fetching ────────────────────────────────────────────────────

      // Stablecoins only (USDC/USDT/USDS pegged at $1). Volatile mints
      // (SOL, JitoSOL, JUP) must never resolve to a hardcoded price: an
      // unresolved volatile price stays 0 so money-critical callers fail
      // closed instead of sizing legs at a stale fiction.
      const fallbackPrices: FallbackPriceMap = new Map([
        [USDC_MINT, 1.0],
        ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", 1.0],
        ["7i5KKsX2weiTkry7jA4ZwSu2SmtUa4rCCi4t8U9b3bR2", 1.0],
      ]);

      const PRICE_CACHE_TTL_MS = 60_000;
      const PRICE_MISS_CACHE_TTL_MS = 10 * 60_000;
      // Wallet valuation may bridge a transient provider miss with the last
      // observed live price for up to 1h (field incident 2026-12-15: a token
      // held in the wallet priced every cycle for 24m, then one miss across
      // all providers dropped wallet equity ~40% and falsely armed the daily
      // drawdown pause after an empty-reap). Beyond this window valuation
      // stays fail-closed (excluded), and never-priced tokens are always
      // excluded — there is still no hardcoded fallback price.
      const LAST_KNOWN_WALLET_PRICE_MAX_AGE_MS = 60 * 60_000;
      const MAX_PRICE_CACHE_ENTRIES = 5000;
      const COINGECKO_BATCH_SIZE = 25;
      const COINGECKO_DELAY_MS = 1_200;

      interface PriceCacheEntry {
        readonly price: number;
        readonly fetchedAt: number;
      }

      const priceCache = new Map<string, PriceCacheEntry>();
      const lastKnownPriceCache = new Map<string, PriceCacheEntry>();
      const negativePriceCache = new Map<string, number>();

      function getCachedPrice(mint: string): number | undefined {
        const entry = priceCache.get(mint);
        if (!entry) return undefined;
        if (Date.now() - entry.fetchedAt > PRICE_CACHE_TTL_MS) {
          priceCache.delete(mint);
          return undefined;
        }
        return entry.price;
      }

      function setCachedPrice(mint: string, price: number, fetchedAt = Date.now()): void {
        const observedAt = Number.isFinite(fetchedAt)
          ? Math.min(fetchedAt, Date.now())
          : Date.now();
        const entry = { price, fetchedAt: observedAt };
        priceCache.set(mint, entry);
        lastKnownPriceCache.set(mint, entry);
        trimOldestCacheEntries(priceCache, MAX_PRICE_CACHE_ENTRIES);
        trimOldestCacheEntries(lastKnownPriceCache, MAX_PRICE_CACHE_ENTRIES);
        negativePriceCache.delete(mint);
      }

      /** Last live finite price for a mint within the wallet grace window. */
      function lastKnownWalletPrice(mint: string, now: number): number | undefined {
        const entry = lastKnownPriceCache.get(mint);
        if (!entry) return undefined;
        if (now - entry.fetchedAt > LAST_KNOWN_WALLET_PRICE_MAX_AGE_MS) return undefined;
        return isQuotablePrice(entry.price) ? entry.price : undefined;
      }

      function fetchHeliusPrices(
        missing: ReadonlyArray<string>,
      ): Effect.Effect<Record<string, number>, never> {
        if (missing.length === 0 || !config.heliusApiKey || (config.heliusDasDisabled ?? false)) {
          return Effect.succeed({});
        }
        return Effect.gen(function* () {
          const result: Record<string, number> = {};
          const recordPrice = (mint: string, asset: HeliusAssetResponse | null): void => {
            const price = asset ? readHeliusPrice(asset) : undefined;
            if (price !== undefined) {
              result[mint] = price;
              setCachedPrice(mint, price);
            }
          };
          const unique = [...new Set(missing)];
          for (let offset = 0; offset < unique.length; offset += HELIUS_ASSET_BATCH_MAX_IDS) {
            const chunk = unique.slice(offset, offset + HELIUS_ASSET_BATCH_MAX_IDS);
            const batch = yield* Effect.result(fetchHeliusAssetBatch(chunk));
            if (batch._tag === "Success") {
              for (const [mint, asset] of batch.success) recordPrice(mint, asset);
              continue;
            }
            logger.debug("Helius getAssetBatch unavailable — falling back to getAsset", {
              mints: chunk.length,
              error: String(batch.failure),
            });
            yield* Effect.forEach(
              chunk,
              (mint) =>
                fetchHeliusAsset(mint).pipe(
                  Effect.catch((err) => {
                    logger.debug("Helius asset price unavailable", {
                      mint,
                      error: String(err),
                    });
                    return Effect.succeed(null);
                  }),
                  Effect.tap((asset) => Effect.sync(() => recordPrice(mint, asset))),
                ),
              { concurrency: 5 },
            );
          }
          return result;
        });
      }

      function parseJupiterPriceResponse(
        json: JupiterPricePayload,
        missing: ReadonlyArray<string>,
      ) {
        const result: Record<string, number> = {};
        for (const mint of missing) {
          const price = parseJupiterMintPrice(json, mint);
          if (isQuotablePrice(price)) {
            result[mint] = price;
            setCachedPrice(mint, price);
          }
        }
        return result;
      }

      function fetchJupiterPriceChunk(
        chunk: ReadonlyArray<string>,
      ): Effect.Effect<Record<string, number>, never> {
        return Effect.gen(function* () {
          const primary = buildJupiterPriceRequest(chunk);
          const primaryRes = yield* Effect.tryPromise(() =>
            jupiterFetch(primary.url, primary.requestInit, "advisory"),
          );
          if (primaryRes.ok) {
            // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
            const json = (yield* Effect.tryPromise(() => primaryRes.json())) as JupiterPricePayload;
            const parsed = parseJupiterPriceResponse(json, chunk);
            if (Object.keys(parsed).length > 0) return parsed;
          }
          // Primary blank/429/5xx → try the keyless lite host once (same schema).
          const lite = buildJupiterLitePriceRequest(chunk);
          const liteRes = yield* Effect.tryPromise(() => fetch(lite.url, lite.requestInit));
          if (!liteRes.ok) return {};
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          const liteJson = (yield* Effect.tryPromise(() => liteRes.json())) as JupiterPricePayload;
          return parseJupiterPriceResponse(liteJson, chunk);
        }).pipe(Effect.catch(() => Effect.succeed({})));
      }

      function fetchJupiterPrices(
        missing: ReadonlyArray<string>,
      ): Effect.Effect<Record<string, number>, never> {
        if (missing.length === 0) return Effect.succeed({});
        return Effect.gen(function* () {
          const result: Record<string, number> = {};
          for (let start = 0; start < missing.length; start += JUPITER_PRICE_MAX_IDS) {
            const chunk = missing.slice(start, start + JUPITER_PRICE_MAX_IDS);
            const parsed = yield* fetchJupiterPriceChunk(chunk);
            for (const [mint, price] of Object.entries(parsed)) result[mint] = price;
          }
          return result;
        });
      }

      function fetchDefillamaPrices(
        missing: ReadonlyArray<string>,
      ): Effect.Effect<Record<string, number>, never> {
        if (missing.length === 0 || config.defillamaEnabled === false) return Effect.succeed({});
        return Effect.gen(function* () {
          const coins = yield* Effect.tryPromise(() => fetchDefillamaCoins(missing));
          const result: Record<string, number> = {};
          for (const mint of missing) {
            const price = coins.get(mint)?.priceUsd;
            if (price !== null && price !== undefined && price > 0) {
              result[mint] = price;
              setCachedPrice(mint, price);
            }
          }
          return result;
        }).pipe(Effect.catch(() => Effect.succeed({})));
      }

      function fetchDexscreenerPrices(
        missing: ReadonlyArray<string>,
      ): Effect.Effect<Record<string, number>, never> {
        if (missing.length === 0 || config.dexscreenerEnabled === false) return Effect.succeed({});
        return Effect.gen(function* () {
          const fetched = yield* Effect.tryPromise(() => getDexscreenerTokenPrices(missing));
          const result: Record<string, number> = {};
          for (const mint of missing) {
            const price = fetched.get(mint);
            if (price !== undefined && price > 0) {
              result[mint] = price;
              setCachedPrice(mint, price);
            }
          }
          return result;
        }).pipe(Effect.catch(() => Effect.succeed({})));
      }

      /** CoinGecko `/simple/price` for SOL/USDC/USDT/PYUSD when mint-based
       *  providers miss — keeps wallet equity online through Jupiter bans. */
      function fetchMajorSpotPrices(
        missing: ReadonlyArray<string>,
      ): Effect.Effect<Record<string, number>, never> {
        const majors = missing.filter((mint) => mint in MAJOR_SPOT_COINGECKO_IDS);
        if (majors.length === 0) return Effect.succeed({});
        return Effect.gen(function* () {
          const coinGeckoApiKey = process.env.COINGECKO_API_KEY?.trim() ?? "";
          const request = buildMajorSpotPriceRequest(majors, coinGeckoApiKey);
          if (request === null) return {};
          const res = yield* Effect.tryPromise(() => fetch(request.url, request.requestInit));
          if (!res.ok) return {};
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          const json = (yield* Effect.tryPromise(() => res.json())) as CoinGeckoSimplePricePayload;
          const parsed = parseMajorSpotPrices(json, majors);
          for (const [mint, price] of Object.entries(parsed)) {
            setCachedPrice(mint, price);
          }
          return parsed;
        }).pipe(Effect.catch(() => Effect.succeed({})));
      }

      function fetchCoinGeckoBatch(
        batch: ReadonlyArray<string>,
        apiKey: string,
        result: Record<string, number>,
      ) {
        return Effect.gen(function* () {
          const { url, requestInit } = buildCoinGeckoBatchRequest(batch, apiKey);
          const res = yield* Effect.tryPromise(() => fetch(url, requestInit));
          if (!res.ok) return;
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          const json = (yield* Effect.tryPromise(() => res.json())) as CoinGeckoPricePayload;
          applyCoinGeckoBatchPrices(result, json, batch, setCachedPrice);
        });
      }

      function fetchCoinGeckoPrices(
        missing: ReadonlyArray<string>,
      ): Effect.Effect<Record<string, number>, never> {
        if (missing.length === 0) return Effect.succeed({});
        return Effect.gen(function* () {
          const result: Record<string, number> = {};
          const coinGeckoApiKey = process.env.COINGECKO_API_KEY?.trim() ?? "";
          for (let i = 0; i < missing.length; i += COINGECKO_BATCH_SIZE) {
            yield* fetchCoinGeckoBatch(
              missing.slice(i, i + COINGECKO_BATCH_SIZE),
              coinGeckoApiKey,
              result,
            );
            if (i + COINGECKO_BATCH_SIZE < missing.length) {
              yield* Effect.sleep(COINGECKO_DELAY_MS);
            }
          }
          return result;
        }).pipe(Effect.catch(() => Effect.succeed({})));
      }

      /** Resolves the cached price layers (price cache, token metadata price,
       * negative cache) for the requested mints; returns the populated map and
       * the mints that still need a provider fetch. */
      function resolveCachedPrices(
        mints: ReadonlyArray<string>,
        useFallback: boolean,
        provenanceOut: Map<string, string> | undefined,
      ) {
        const prices: Record<string, number> = {};
        const missing: string[] = [];
        for (const mint of new Set(mints)) {
          const cached = getCachedPrice(mint);
          if (cached !== undefined) {
            prices[mint] = cached;
            continue;
          }
          if (
            resolveMetadataPriceLayer(
              mint,
              tokenMetaCache.get(mint),
              prices,
              tokenMetaCache,
              setCachedPrice,
              PRICE_CACHE_TTL_MS,
            )
          ) {
            continue;
          }
          if (
            resolveNegativeCacheLayer(
              mint,
              prices,
              useFallback,
              fallbackPrices,
              provenanceOut,
              negativePriceCache,
              priceMissTtlForMint(mint, PRICE_MISS_CACHE_TTL_MS),
            )
          ) {
            continue;
          }
          missing.push(mint);
        }
        return { prices, missing };
      }

      /** Merges one provider's resolved prices into `prices` (with provenance)
       * and returns the mints the provider did not resolve. */
      function mergeProviderPrices(
        mints: ReadonlyArray<string>,
        fetched: Readonly<Record<string, number>>,
        prices: Record<string, number>,
        provenanceOut: Map<string, string> | undefined,
        useFallback: boolean,
        sourcesAttempted: string[],
      ): string[] {
        const missing: string[] = [];
        for (const mint of mints) {
          const price = fetched[mint];
          if (price !== undefined) {
            prices[mint] = price;
            if (provenanceOut && !useFallback) {
              provenanceOut.set(mint, sourcesAttempted.join(","));
            }
          } else {
            missing.push(mint);
          }
        }
        return missing;
      }

      /** Books still-unresolved mints: negative-cache them and apply the
       * fallback (or 0) price with provenance. */
      function applyFallbackForUnresolved(
        mints: ReadonlyArray<string>,
        prices: Record<string, number>,
        useFallback: boolean,
        provenanceOut: Map<string, string> | undefined,
        sourcesAttempted: string[],
      ): void {
        for (const mint of mints) {
          negativePriceCache.set(mint, Date.now());
          trimOldestCacheEntries(negativePriceCache, MAX_PRICE_CACHE_ENTRIES);
          prices[mint] = useFallback ? (fallbackPrices.get(mint) ?? 0) : 0;
          if (provenanceOut && !useFallback) {
            provenanceOut.set(mint, sourcesAttempted.join(","));
          }
        }
      }

      function fetchTokenPrices(
        mints: ReadonlyArray<string>,
        opts?: {
          readonly useFallback?: boolean;
          /** Mutable out-param: populated with per-mint provenance for unresolved
           * mints (those resolving to 0 when useFallback is false). Callers in the
           * wallet reconciliation path pass this so warnUnpricedWalletMintOnce can
           * report which pricing sources were actually attempted vs. short-
           * circuited by the negative cache. */
          readonly provenanceOut?: Map<string, string>;
        },
      ): Effect.Effect<Record<string, number>, Error> {
        const useFallback = opts?.useFallback ?? true;
        const provenanceOut = opts?.provenanceOut;
        return Effect.gen(function* () {
          const { prices, missing } = resolveCachedPrices(mints, useFallback, provenanceOut);
          if (missing.length === 0) return prices;

          const sourcesAttempted: string[] = [];

          // Keyless-first pricing: the shared Helius key 429s under
          // load, so the HOT path must prefer the keyless providers (Jupiter,
          // DefiLlama, DexScreener, CoinGecko) and only fall to Helius DAS
          // getAsset for mints the keyless sources miss. Previously Helius was tried FIRST, so every missing
          // mint burned the key's rate limit and added retry backoff latency
          // before the keyless crawl even ran. Reordering is safe: Jupiter/
          // CoinGecko prices are what the keyless fallback already served.
          sourcesAttempted.push("jupiter");
          const jupiterPrices = yield* fetchJupiterPrices(missing);
          const defillamaMissing = mergeProviderPrices(
            missing,
            jupiterPrices,
            prices,
            provenanceOut,
            useFallback,
            sourcesAttempted,
          );
          if (defillamaMissing.length === 0) return prices;

          sourcesAttempted.push("defillama");
          const defillamaPrices = yield* fetchDefillamaPrices(defillamaMissing);
          const dexscreenerMissing = mergeProviderPrices(
            defillamaMissing,
            defillamaPrices,
            prices,
            provenanceOut,
            useFallback,
            sourcesAttempted,
          );
          if (dexscreenerMissing.length === 0) return prices;

          sourcesAttempted.push("dexscreener");
          const dexscreenerPrices = yield* fetchDexscreenerPrices(dexscreenerMissing);
          const coinGeckoMissing = mergeProviderPrices(
            dexscreenerMissing,
            dexscreenerPrices,
            prices,
            provenanceOut,
            useFallback,
            sourcesAttempted,
          );
          if (coinGeckoMissing.length === 0) return prices;

          sourcesAttempted.push("coingecko");
          const cgPrices = yield* fetchCoinGeckoPrices(coinGeckoMissing);
          const heliusMissing = mergeProviderPrices(
            coinGeckoMissing,
            cgPrices,
            prices,
            provenanceOut,
            useFallback,
            sourcesAttempted,
          );
          if (heliusMissing.length === 0) return prices;

          // Helius is the last-resort price source: only for mints neither
          // keyless provider resolved. Never attempted when no key is configured.
          if (config.heliusApiKey) sourcesAttempted.push("helius");
          const heliusPrices = yield* fetchHeliusPrices(heliusMissing);
          const majorMissing = mergeProviderPrices(
            heliusMissing,
            heliusPrices,
            prices,
            provenanceOut,
            useFallback,
            sourcesAttempted,
          );
          if (majorMissing.length === 0) return prices;

          // Last keyless resort for majors only: /simple/price by coin id.
          // Does not price exotics — those stay fail-closed / negative-cached.
          sourcesAttempted.push("coingecko-spot");
          const majorSpotPrices = yield* fetchMajorSpotPrices(majorMissing);
          const unresolved = mergeProviderPrices(
            majorMissing,
            majorSpotPrices,
            prices,
            provenanceOut,
            useFallback,
            sourcesAttempted,
          );
          applyFallbackForUnresolved(
            unresolved,
            prices,
            useFallback,
            provenanceOut,
            sourcesAttempted,
          );

          return prices;
        });
      }

      const WALLET_BALANCE_CACHE_TTL_MS = 30_000;
      const tokenBalanceCache = new Map<string, { value: bigint; expiresAt: number }>();
      let nativeSolBalanceCache: { value: bigint; expiresAt: number } | undefined;
      // BR17: wallet holdings snapshot marker for snapshot-backed
      // readTokenBalance. Written only after a successful snapshot read whose
      // SPL enumeration succeeded (`holdingsKnown`), cleared on invalidation.
      let walletSnapshotMarker:
        | {
            readonly fetchedAt: number;
            readonly holdingsKnown: boolean;
            readonly held: ReadonlyMap<
              string,
              { readonly amountAtomic: bigint; readonly decimals: number }
            >;
          }
        | undefined;
      let walletSnapshotGeneration = 0;
      let warnedUnparsedWalletFallback = false;
      // Mint decimals are immutable; cache resolved decimals across snapshots
      // so the base64 token-account path never repeats mint reads.
      const walletMintDecimalsCache = new Map<string, number>();

      // Real position mark cache (getPositionValueUsd): short TTL so the
      // per-cycle value loop and the claim path share one position read.
      const POSITION_VALUE_CACHE_TTL_MS = 60_000;
      const positionValueCache = new Map<string, { value: number; fetchedAt: number }>();
      // BR5: one shared position-account read for the value/claim readers.
      // dlmm.getPosition costs ~40 KB wire (account + clock + covering bin
      // arrays); a claim pass previously paid it 4-5x for the same account
      // (harvest gate + claimFees + claimRewards + TA reads). 15 s TTL —
      // claim builders tolerate seconds-stale pending amounts (the on-chain
      // instruction claims actuals; cached data only picks bins). Exit and
      // rebalance paths deliberately bypass this cache (freshness-critical)
      // and every mutation clears it via invalidateBalanceCaches.
      const POSITION_DATA_CACHE_TTL_MS = 15_000;
      // BR5: wash-evidence TTL. getPoolWashEvidence fetches ~80-200 KB of
      // Helius enhanced transactions per call and the launch radar cleared
      // + refetched the top-30 every 120 s (~18 MB raw/cycle when the lane
      // is on). Evidence is a concentration statistic over the last 40 txs;
      // 30 min staleness is acceptable for an advisory fail-open gate.
      // Only scored evidence caches — fetch failures stay uncached (null).
      const WASH_EVIDENCE_CACHE_TTL_MS = 30 * 60_000;
      const washEvidenceCache = new Map<string, { evidence: WashEvidence; fetchedAt: number }>();

      /**
       * Store wash evidence, sweeping expired entries on write: pools
       * leaving the radar are never read again, so read-path eviction
       * alone would leak entries unboundedly (BR5 review).
       */
      function setWashEvidence(poolAddress: string, evidence: WashEvidence): void {
        const now = Date.now();
        for (const [key, entry] of washEvidenceCache) {
          if (now - entry.fetchedAt >= WASH_EVIDENCE_CACHE_TTL_MS) {
            washEvidenceCache.delete(key);
          }
        }
        washEvidenceCache.set(poolAddress, { evidence, fetchedAt: now });
        trimOldestCacheEntries(washEvidenceCache, 2000);
      }
      const positionDataCache = new Map<
        string,
        { position: MeteoraDlmmPosition; fetchedAt: number }
      >();
      // Generation guard (BR5 review): a read that STARTED before a mutation
      // must not resurrect pre-mutation data when it completes after the
      // invalidation cleared the cache. Bumped in invalidateBalanceCaches.
      let positionDataGeneration = 0;

      function getPositionCached(
        dlmm: MeteoraDlmmClient,
        poolAddress: string,
        positionPubKey: string,
      ): Effect.Effect<MeteoraDlmmPosition, Error> {
        const cacheKey = `${poolAddress}:${positionPubKey}`;
        const now = Date.now();
        // Opportunistic prune bounds the map by positions touched per TTL.
        for (const [key, entry] of positionDataCache) {
          if (now - entry.fetchedAt >= POSITION_DATA_CACHE_TTL_MS) {
            positionDataCache.delete(key);
          }
        }
        const cached = positionDataCache.get(cacheKey);
        if (cached !== undefined) return Effect.succeed(cached.position);
        return Effect.gen(function* () {
          const startedGeneration = positionDataGeneration;
          const position = yield* Effect.tryPromise(() =>
            dlmm.getPosition(new PublicKey(positionPubKey)),
          );
          if (positionDataGeneration === startedGeneration) {
            positionDataCache.set(cacheKey, { position, fetchedAt: Date.now() });
            trimOldestCacheEntries(positionDataCache, 5000);
          }
          return position;
        });
      }
      const datapiPositionCache = new PositionCrawlCache(90_000);

      function freshSnapshotTokenBalance(mintAddress: string): bigint | undefined {
        const snapshot = walletSnapshotMarker;
        if (snapshot === undefined || !snapshot.holdingsKnown) return undefined;
        if (Date.now() - snapshot.fetchedAt >= WALLET_BALANCE_CACHE_TTL_MS) return undefined;
        return snapshot.held.get(mintAddress)?.amountAtomic ?? 0n;
      }

      /**
       * Fresh point-in-time SPL balance for one mint across BOTH token
       * programs. Deliberately bypasses the snapshot/balance caches: mutation
       * accounting needs the chain value at this exact instant (a stale
       * pre-tx value served again post-tx measures an exact-zero delta).
       */
      function readTokenBalanceOnChain(
        mint: PublicKey,
        deltaRetry = false,
      ): Effect.Effect<bigint, Error> {
        return Effect.gen(function* () {
          const activeWallet = wallet;
          if (!activeWallet) return 0n;
          const rpcOpts = deltaRetry
            ? { allowRateLimitedEndpoints: true, skipBackoffRetry: true }
            : undefined;
          // BR5: unparsed read + local unpack (165 B/account on the wire vs
          // ~0.5 KB parsed JSON). Amount-only consumer — no decimals needed.
          // Query each token program by `{ programId }` and filter the mint
          // locally: web3.js serializes a filter containing `mint` as
          // `{ mint }` only (dropping programId), so passing `{ mint, programId }`
          // in the loop fetched the SAME accounts twice and double-counted the
          // balance (legacy-only or Token-2022-only both read 2x). Accounts
          // partition by owner program, so summing both reads counts each once.
          let total = 0n;
          for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
            const accounts = yield* rpcCall(
              (conn) =>
                conn.getTokenAccountsByOwner(
                  activeWallet.publicKey,
                  { programId },
                  TOKEN_ACCOUNT_HEADER_CONFIG,
                ),
              rpcOpts,
            );
            for (const account of accounts.value) {
              // Only accept accounts owned by this iteration's program: a
              // misbehaving RPC that ignores the filter must not double-count.
              if (!account.account.owner.equals(programId)) continue;
              const decoded = decodeSplTokenAccount(
                account.pubkey,
                account.account,
                account.account.owner,
              );
              if (decoded !== null && decoded.mint.equals(mint)) total += decoded.amount;
            }
          }
          return total;
        });
      }

      function readTokenBalance(mintAddress: string): Effect.Effect<bigint, Error> {
        return Effect.gen(function* () {
          if (!wallet) return 0n;
          // Validate the mint before the snapshot shortcut: an absent mint in
          // a fresh snapshot is a real zero balance only for a valid pubkey;
          // malformed strings must still fail like the RPC path did.
          const mint = new PublicKey(mintAddress);
          // BR17: a fresh, complete wallet holdings snapshot already contains
          // every positive SPL balance across both token programs (and an
          // absent mint means a zero balance), so serve it with zero RPCs.
          const fromSnapshot = freshSnapshotTokenBalance(mintAddress);
          if (fromSnapshot !== undefined) return fromSnapshot;
          const cached = tokenBalanceCache.get(mintAddress);
          if (cached && cached.expiresAt > Date.now()) return cached.value;
          const total = yield* readTokenBalanceOnChain(mint);
          tokenBalanceCache.set(mintAddress, {
            value: total,
            expiresAt: Date.now() + WALLET_BALANCE_CACHE_TTL_MS,
          });
          trimOldestCacheEntries(tokenBalanceCache, 5000);
          return total;
        });
      }

      function readNativeSolBalance(opts?: {
        readonly force?: boolean;
        readonly deltaRetry?: boolean;
      }): Effect.Effect<bigint, Error> {
        return Effect.gen(function* () {
          if (!wallet) return 0n;
          if (
            !opts?.force &&
            nativeSolBalanceCache &&
            nativeSolBalanceCache.expiresAt > Date.now()
          ) {
            return nativeSolBalanceCache.value;
          }
          const rpcOpts =
            opts?.deltaRetry === true
              ? { allowRateLimitedEndpoints: true, skipBackoffRetry: true }
              : undefined;
          const value = BigInt(
            yield* rpcCall((conn) => conn.getBalance(wallet.publicKey), rpcOpts),
          );
          nativeSolBalanceCache = {
            value,
            expiresAt: Date.now() + WALLET_BALANCE_CACHE_TTL_MS,
          };
          return value;
        });
      }

      function cachedMintDecimals(mint: string): number | undefined {
        const known = KNOWN_MINT_DECIMALS.get(mint);
        if (known !== undefined) return known.decimals;
        const walletCached = walletMintDecimalsCache.get(mint);
        if (walletCached !== undefined) return walletCached;
        const metaDecimals = tokenMetaCache.get(mint)?.meta.decimals;
        if (
          metaDecimals !== undefined &&
          Number.isInteger(metaDecimals) &&
          metaDecimals >= 0 &&
          metaDecimals <= 255
        ) {
          return metaDecimals;
        }
        return undefined;
      }

      /** Legacy parsed all-accounts reader: fallback only when base64 decode fails. */
      function readWalletHoldingsParsed(): Effect.Effect<
        Map<string, { amountAtomic: bigint; decimals: number }>,
        Error
      > {
        return Effect.gen(function* () {
          const held = new Map<string, { amountAtomic: bigint; decimals: number }>();
          const activeWallet = wallet;
          if (!activeWallet) return held;
          for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
            const accounts = yield* rpcCall((conn) =>
              conn.getParsedTokenAccountsByOwner(activeWallet.publicKey, { programId }),
            );
            for (const account of accounts.value) {
              const row = parseHoldingRow(account.account.data);
              if (row === null) continue;
              accumulateHoldingRow(held, row);
            }
          }
          return held;
        });
      }

      interface RawWalletHolding {
        readonly mint: string;
        readonly amountAtomic: bigint;
      }

      function decodeRawWalletHoldings(
        accounts: ReadonlyArray<{
          readonly pubkey: PublicKey;
          readonly account: AccountInfo<Buffer>;
        }>,
        programId: PublicKey,
      ): RawWalletHolding[] | null {
        const rows: RawWalletHolding[] = [];
        for (const account of accounts) {
          const decoded = decodeSplTokenAccount(account.pubkey, account.account, programId);
          if (decoded === null) return null;
          if (decoded.amount <= 0n) continue; // skip empty / rent-only ATAs
          rows.push({ mint: decoded.mint.toBase58(), amountAtomic: decoded.amount });
        }
        return rows;
      }

      function readMintDecimalsFromInfo(
        info: AccountInfo<Buffer> | null | undefined,
      ): number | null {
        if (info === null || info === undefined) return null;
        if (!info.owner.equals(TOKEN_PROGRAM_ID) && !info.owner.equals(TOKEN_2022_PROGRAM_ID)) {
          return null;
        }
        return decodeMintDecimals(info.data);
      }

      function resolveMissingMintDecimals(
        rawRows: ReadonlyArray<RawWalletHolding>,
      ): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          const missingMints = [
            ...new Set(
              rawRows
                .map((row) => row.mint)
                .filter((mint) => cachedMintDecimals(mint) === undefined),
            ),
          ];
          if (missingMints.length === 0) return;
          for (let start = 0; start < missingMints.length; start += MINT_DECIMALS_BATCH_SIZE) {
            const chunk = missingMints.slice(start, start + MINT_DECIMALS_BATCH_SIZE);
            const infos = yield* rpcCall((conn) =>
              conn.getMultipleAccountsInfo(
                chunk.map((mint) => new PublicKey(mint)),
                { dataSlice: { offset: SPL_MINT_DECIMALS_OFFSET, length: 1 } },
              ),
            );
            if (infos.length !== chunk.length) {
              return yield* Effect.fail(
                new WalletHoldingsDecodeError(
                  `Mint decimals batch returned ${infos.length} accounts for ${chunk.length} mints`,
                ),
              );
            }
            for (let index = 0; index < chunk.length; index += 1) {
              const mint = chunk[index]!;
              const decimals = readMintDecimalsFromInfo(infos[index]);
              if (decimals === null) {
                return yield* Effect.fail(
                  new WalletHoldingsDecodeError(`Mint decimals unavailable for ${mint}`),
                );
              }
              walletMintDecimalsCache.set(mint, decimals);
              trimOldestCacheEntries(walletMintDecimalsCache, 5000);
            }
          }
        });
      }

      /**
       * BR17: unparsed base64 all-accounts reader + local SPL layout decode.
       * Decimals are immutable so known/cached mints pay zero extra calls; any
       * missing mint decimals are resolved in one batched `getMultipleAccounts`
       * dataSlice (byte 44) read. Fails (triggering parsed fallback) on any
       * malformed account, wrong program owner, uninitialized state, or
       * unreadable mint decimals so malformed data can never corrupt balances.
       */
      function readWalletHoldingsUnparsed(): Effect.Effect<
        Map<string, { amountAtomic: bigint; decimals: number }>,
        Error
      > {
        return Effect.gen(function* () {
          const held = new Map<string, { amountAtomic: bigint; decimals: number }>();
          const activeWallet = wallet;
          if (!activeWallet) return held;
          const rawRows: RawWalletHolding[] = [];
          for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
            const accounts = yield* rpcCall((conn) =>
              conn.getTokenAccountsByOwner(
                activeWallet.publicKey,
                { programId },
                TOKEN_ACCOUNT_HEADER_CONFIG,
              ),
            );
            const rows = decodeRawWalletHoldings(accounts.value, programId);
            if (rows === null) {
              return yield* Effect.fail(
                new WalletHoldingsDecodeError(
                  `Malformed SPL token accounts for program ${programId.toBase58()}`,
                ),
              );
            }
            rawRows.push(...rows);
          }
          if (rawRows.length === 0) return held;
          yield* resolveMissingMintDecimals(rawRows);

          for (const row of rawRows) {
            const decimals = cachedMintDecimals(row.mint);
            if (decimals === undefined) {
              return yield* Effect.fail(
                new WalletHoldingsDecodeError(
                  `Unresolved mint decimals for wallet holding ${row.mint}`,
                ),
              );
            }
            accumulateHoldingRow(held, {
              mint: row.mint,
              amountAtomic: row.amountAtomic,
              decimals,
            });
          }
          return held;
        });
      }

      /**
       * Raw per-mint SPL holdings across Token Program + Token-2022, WITHOUT
       * USD pricing. Two unfiltered reads capture all ATAs (pool residues,
       * reward mints, wSOL); amounts accumulate per mint. Used by
       * readWalletSnapshot (which adds pricing) and by the exit path's
       * before/after withdrawal-delta measurement (issue #205 — the delta only
       * needs amounts, and pricing must not delay broadcasting an exit).
       *
       * BR17: base64 responses decoded locally; decoded-failure degrades to the
       * legacy parsed reader so semantics/error surfaces stay unchanged.
       */
      function readWalletHoldingsRaw(): Effect.Effect<
        ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }>,
        Error
      > {
        return readWalletHoldingsUnparsed().pipe(
          Effect.catch((err) => {
            if (!(err instanceof WalletHoldingsDecodeError)) {
              return Effect.fail(err);
            }
            if (!warnedUnparsedWalletFallback) {
              warnedUnparsedWalletFallback = true;
              logger.warn(
                "Unparsed wallet holdings decode failed — falling back to parsed token accounts",
                { error: underlyingErrorMessage(err) },
              );
            }
            return readWalletHoldingsParsed();
          }),
        );
      }

      /**
       * One chain reconciliation of the wallet: the aggregate USD balance AND
       * the per-mint SPL holdings it is computed from. Both are served from the
       * SAME cached snapshot (same TTL, same invalidation after every mutating
       * tx), so a balance read and a holdings read can never disagree, and a
       * holdings read never triggers an extra RPC round. Paper mode / walletless
       * live returns 0 + an empty map. A failed read FAILS the Effect (mirroring
       * the balance semantics); consumers of getWalletHoldings degrade
       * fail-open (treat it as "no idle capital" for the cycle).
       */
      function liveSolPriceFromSnapshotPrices(prices: Record<string, number>): number | null {
        const price = prices[SOL_MINT];
        return price !== undefined && Number.isFinite(price) && price > 0 ? price : null;
      }

      function readWalletSnapshot(): Effect.Effect<
        {
          totalUsd: number;
          held: ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }>;
          solPriceUsd: number | null;
        },
        Error
      > {
        return Effect.gen(function* () {
          if (!wallet) {
            recordUnpricedWalletSnapshot(new Set());
            return {
              totalUsd: 0,
              held: new Map<string, { readonly amountAtomic: bigint; readonly decimals: number }>(),
              solPriceUsd: null,
            };
          }
          const startedGeneration = walletSnapshotGeneration;

          // Native SOL lamports — the system account, read separately from any
          // wrapped-SOL (wSOL) token accounts below. The two live in distinct
          // storage, so they never double-count.
          const lamports = Number(yield* readNativeSolBalance());

          // Reconcile EVERY SPL token account the wallet holds, across both the
          // legacy Token Program and Token-2022 (see readWalletHoldingsRaw).
          //
          // Keyless/public RPC endpoints do not all serve
          // getParsedTokenAccountsByOwner (some return "Method not found", others
          // 403). When SPL enumeration fails, degrade the snapshot to NATIVE SOL
          // ONLY — getBalance works on every endpoint — instead of failing the
          // whole read. Native SOL is real capital and must not be dropped just
          // because SPL enumeration is unavailable; a degraded (SOL-only)
          // balance still under-reports SPL holdings, but never fails the cycle
          // and never over-reports. Warn once per process.
          let holdingsKnown = true;
          const held = yield* readWalletHoldingsRaw().pipe(
            Effect.catch((err) => {
              holdingsKnown = false;
              if (!warnedSplEnumerationFailure) {
                warnedSplEnumerationFailure = true;
                logger.warn(
                  "SPL token-account enumeration failed — wallet balance degrades to native SOL only (fail-closed)",
                  { error: underlyingErrorMessage(err) },
                );
              }
              return Effect.succeed(
                new Map<string, { readonly amountAtomic: bigint; readonly decimals: number }>(),
              );
            }),
          );

          // Price every discovered mint plus native SOL in ONE batched call.
          // useFallback: false — an unresolvable price becomes 0 below (never a
          // hardcoded fallback), so the valuation can skip it fail-closed.
          const allMints = [...new Set([...held.keys(), SOL_MINT])];
          const priceProvenance = new Map<string, string>();
          const prices = yield* fetchTokenPrices(allMints, {
            useFallback: false,
            provenanceOut: priceProvenance,
          });
          // Coherent SOL-equity denominator: capture the live SOL price from
          // this snapshot's price batch BEFORE the 1h last-known rescue below
          // (the rescue is valid for wallet USD marks but must never feed SOL
          // conversion — a stale denominator would fabricate SOL drawdown).
          const liveSolPriceUsd = liveSolPriceFromSnapshotPrices(prices);
          // Transient price-provider miss rescue: a mint this adapter saw
          // with a live finite price within the last hour keeps that last
          // observed price rather than collapsing to $0 for the snapshot (a
          // one-cycle provider outage must not fabricate a drawdown). Never-
          // priced mints and prices older than the grace window stay excluded.
          const valuationNow = Date.now();
          for (const mint of allMints) {
            const livePrice = prices[mint];
            if (livePrice !== undefined && Number.isFinite(livePrice) && livePrice > 0) continue;
            const fallbackPrice = lastKnownWalletPrice(mint, valuationNow);
            if (fallbackPrice === undefined) continue;
            prices[mint] = fallbackPrice;
            priceProvenance.set(mint, "last-known");
          }

          // FAIL-CLOSED valuation: there is deliberately NO hardcoded fallback
          // price here. The old path valued unresolved SOL at a hardcoded $165,
          // which is how a SOL-heavy wallet over-reported by ~$27. A token with
          // no finite USD valuation (including any whose last-known price is
          // older than the grace window) is skipped: shrinking the measured
          // portfolio only pauses new entries — EXITs stay free, so capital is
          // protected, and sizing keeps its own min floor.
          let totalUsd = 0;
          const unpricedWalletMints = new Set<string>();
          const solAmountAtomic = BigInt(lamports);
          const solUsd = priceWalletSol(
            lamports,
            prices[SOL_MINT],
            priceProvenance.get(SOL_MINT),
            unpricedWalletMints,
          );
          totalUsd = addWalletUsd(
            totalUsd,
            solUsd,
            SOL_MINT,
            solAmountAtomic,
            9,
            priceProvenance.get(SOL_MINT),
            unpricedWalletMints,
          );

          for (const [mint, balance] of held) {
            const amountUsd = priceWalletHolding(
              mint,
              balance,
              prices[mint],
              priceProvenance.get(mint),
              unpricedWalletMints,
            );
            totalUsd = addWalletUsd(
              totalUsd,
              amountUsd,
              mint,
              balance.amountAtomic,
              balance.decimals,
              priceProvenance.get(mint),
              unpricedWalletMints,
            );
          }

          recordUnpricedWalletSnapshot(unpricedWalletMints);
          if (startedGeneration === walletSnapshotGeneration) {
            walletSnapshotMarker = { fetchedAt: Date.now(), holdingsKnown, held };
          }
          return { totalUsd, held, solPriceUsd: liveSolPriceUsd };
        });
      }

      const [cachedWalletSnapshot, invalidateWalletSnapshot] =
        yield* Effect.cachedInvalidateWithTTL(readWalletSnapshot(), WALLET_BALANCE_CACHE_TTL_MS);
      const cachedWalletBalance = Effect.map(cachedWalletSnapshot, (snapshot) => snapshot.totalUsd);
      const cachedWalletValuation = Effect.map(cachedWalletSnapshot, (snapshot) => ({
        walletBalanceUsd: snapshot.totalUsd,
        solPriceUsd: snapshot.solPriceUsd,
      }));
      const cachedWalletHoldings = Effect.map(cachedWalletSnapshot, (snapshot) => snapshot.held);

      const invalidateBalanceCaches = Effect.sync(() => {
        activeBinMemo.clear();
        activeSliceMemo.clear();
        binPriceCache.clear();
        binsAroundMemo.clear();
        binsAroundMemoGeneration += 1;
        tokenBalanceCache.clear();
        walletSnapshotMarker = undefined;
        walletSnapshotGeneration += 1;
        nativeSolBalanceCache = undefined;
        // Position marks read the same on-chain accounts a mutation rewrites:
        // a rebalance preserves positionPubKey, so without clearing this cache
        // the next valuation would serve a pre-mutation mark (up to 60s) into
        // trailing-stop / IL / dust decisions.
        positionValueCache.clear();
        positionDataCache.clear();
        positionDataGeneration += 1;
      }).pipe(Effect.andThen(invalidateWalletSnapshot));

      const quotedByRawPayload = new WeakMap<object, SwapQuote>();
      const preparedTransactions = new Map<string, number>();
      const simulatedTransactions = new Map<string, number>();

      function prunePreparedState(now: number): void {
        for (const [transaction, createdAt] of preparedTransactions) {
          if (now - createdAt > MAX_SWAP_QUOTE_AGE_MS) preparedTransactions.delete(transaction);
        }
        for (const [transaction, createdAt] of simulatedTransactions) {
          if (now - createdAt > MAX_SWAP_QUOTE_AGE_MS) simulatedTransactions.delete(transaction);
        }
      }

      function parseAtomicString(value: JsonValue | undefined): bigint | null {
        if (value === undefined || Object.prototype.toString.call(value) !== STRING_TAG)
          return null;
        try {
          // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
          return BigInt(value as string);
        } catch {
          return null;
        }
      }

      function swapValidationError(
        stage: SwapValidationError["stage"],
        reason: SwapValidationError["reason"],
        message: string,
        cause?: unknown,
      ): SwapValidationError {
        return new SwapValidationError({ stage, reason, message, cause });
      }

      type QuoteRouteStep = { readonly inputMint: string; readonly outputMint: string };

      function validateQuoteMatchesRequest(
        request: SwapRequest,
        payload: JsonObject,
      ): Effect.Effect<void, SwapValidationError> {
        if (payload.inputMint !== request.inputMint || payload.outputMint !== request.outputMint) {
          return Effect.fail(
            swapValidationError(
              "quote",
              "mint_mismatch",
              "Jupiter quote mints do not match request",
            ),
          );
        }
        if (parseAtomicString(payload.inAmount) !== request.amountAtomic) {
          return Effect.fail(
            swapValidationError(
              "quote",
              "amount_mismatch",
              "Jupiter quote input amount does not match request",
            ),
          );
        }
        return Effect.void;
      }

      function validateQuoteSlippage(
        request: SwapRequest,
        payload: JsonObject,
      ): Effect.Effect<void, SwapValidationError> {
        if (payload.slippageBps !== request.slippageBps) {
          return Effect.fail(
            swapValidationError(
              "quote",
              "slippage_exceeded",
              "Jupiter quote slippage does not match request",
            ),
          );
        }
        const configuredSlippageCap = Math.min(
          config.maxSwapSlippageBps ?? HARD_MAX_SWAP_SLIPPAGE_BPS,
          HARD_MAX_SWAP_SLIPPAGE_BPS,
        );
        if (
          !Number.isInteger(request.slippageBps) ||
          request.slippageBps < 0 ||
          request.slippageBps > configuredSlippageCap
        ) {
          return Effect.fail(
            swapValidationError(
              "quote",
              "slippage_exceeded",
              `Swap slippage ${request.slippageBps}bps exceeds ${configuredSlippageCap}bps`,
            ),
          );
        }
        return Effect.void;
      }

      function parseQuotePriceImpactBps(payload: JsonObject): number {
        const priceImpactPct = isStringValue(payload.priceImpactPct)
          ? Number(payload.priceImpactPct)
          : Number.NaN;
        return priceImpactPct * 10_000;
      }

      function validateQuotePriceImpact(
        priceImpactBps: number,
      ): Effect.Effect<void, SwapValidationError> {
        const configuredImpactCap = Math.min(
          config.maxSwapPriceImpactBps ?? HARD_MAX_SWAP_PRICE_IMPACT_BPS,
          HARD_MAX_SWAP_PRICE_IMPACT_BPS,
        );
        if (
          !Number.isFinite(priceImpactBps) ||
          priceImpactBps < 0 ||
          priceImpactBps > configuredImpactCap
        ) {
          return Effect.fail(
            swapValidationError(
              "quote",
              "price_impact_exceeded",
              `Swap price impact exceeds ${configuredImpactCap}bps`,
            ),
          );
        }
        return Effect.void;
      }

      function parseQuoteRoute(payload: JsonObject) {
        if (!Array.isArray(payload.routePlan) || payload.routePlan.length === 0) {
          return Effect.fail(
            swapValidationError(
              "quote",
              "route_mismatch",
              "Jupiter quote returned no usable route",
            ),
          );
        }
        const route: QuoteRouteStep[] = [];
        for (const step of payload.routePlan) {
          if (!isObject(step) || !isObject(step.swapInfo)) {
            return Effect.fail(
              swapValidationError("quote", "malformed_payload", "Jupiter route step is malformed"),
            );
          }
          const routeInputMint = step.swapInfo.inputMint;
          const routeOutputMint = step.swapInfo.outputMint;
          if (!isStringValue(routeInputMint) || !isStringValue(routeOutputMint)) {
            return Effect.fail(
              swapValidationError(
                "quote",
                "malformed_payload",
                "Jupiter route mints are malformed",
              ),
            );
          }
          route.push({ inputMint: routeInputMint, outputMint: routeOutputMint });
        }
        return Effect.succeed(route);
      }

      function validateQuoteRouteContinuity(
        request: SwapRequest,
        route: ReadonlyArray<QuoteRouteStep>,
      ): Effect.Effect<void, SwapValidationError> {
        const firstStep = route[0];
        const lastStep = route.at(-1);
        if (
          !firstStep ||
          !lastStep ||
          firstStep.inputMint !== request.inputMint ||
          lastStep.outputMint !== request.outputMint ||
          route.some((step, index) => index > 0 && route[index - 1]?.outputMint !== step.inputMint)
        ) {
          return Effect.fail(
            swapValidationError("quote", "route_mismatch", "Jupiter route does not match request"),
          );
        }
        return Effect.void;
      }

      function validateQuotePayload(
        request: SwapRequest,
        payload: JsonValue,
        quotedAt: number,
      ): Effect.Effect<SwapQuote, SwapValidationError> {
        return Effect.gen(function* () {
          if (!isObject(payload)) {
            return yield* Effect.fail(
              swapValidationError("quote", "malformed_payload", "Jupiter quote is not an object"),
            );
          }
          yield* validateQuoteMatchesRequest(request, payload);
          yield* validateQuoteSlippage(request, payload);
          const priceImpactBps = parseQuotePriceImpactBps(payload);
          yield* validateQuotePriceImpact(priceImpactBps);
          const outAmountAtomic = parseAtomicString(payload.outAmount);
          const minimumOutAmountAtomic = parseAtomicString(payload.otherAmountThreshold);
          if (
            outAmountAtomic === null ||
            outAmountAtomic <= 0n ||
            minimumOutAmountAtomic === null ||
            minimumOutAmountAtomic <= 0n ||
            minimumOutAmountAtomic > outAmountAtomic
          ) {
            return yield* Effect.fail(
              swapValidationError(
                "quote",
                "malformed_payload",
                "Jupiter quote amounts are invalid",
              ),
            );
          }
          const route = yield* parseQuoteRoute(payload);
          yield* validateQuoteRouteContinuity(request, route);
          return {
            request,
            outAmountAtomic,
            minimumOutAmountAtomic,
            priceImpactBps,
            quotedAt,
            route,
            rawQuote: payload,
          };
        });
      }

      function ensureFreshQuote(
        quote: SwapQuote,
        stage: "prepare" | "simulate" | "submit",
      ): Effect.Effect<void, SwapValidationError> {
        const ageMs = Date.now() - quote.quotedAt;
        if (ageMs < 0 || ageMs > MAX_SWAP_QUOTE_AGE_MS) {
          return Effect.fail(
            swapValidationError(stage, "stale_quote", `Jupiter quote age ${ageMs}ms is invalid`),
          );
        }
        return Effect.void;
      }

      function jupiterHeaders(): RequestHeaders {
        const headers: RequestHeaders = { "Content-Type": "application/json" };
        const apiKey = process.env.JUPITER_API_KEY?.trim() ?? "";
        if (apiKey) headers["x-api-key"] = apiKey;
        return headers;
      }

      function quoteSwap(request: SwapRequest): Effect.Effect<SwapQuote, Error> {
        return Effect.gen(function* () {
          if (request.amountAtomic <= 0n) {
            return yield* Effect.fail(
              new SwapQuoteError({
                message: `Cannot quote swap for non-positive amount: ${request.amountAtomic.toString()}`,
              }),
            );
          }
          if (request.inputMint === request.outputMint) {
            return yield* Effect.fail(
              swapValidationError(
                "quote",
                "route_mismatch",
                "Swap input and output mints must differ",
              ),
            );
          }
          const configuredSlippageCap = Math.min(
            config.maxSwapSlippageBps ?? HARD_MAX_SWAP_SLIPPAGE_BPS,
            HARD_MAX_SWAP_SLIPPAGE_BPS,
          );
          if (
            !Number.isInteger(request.slippageBps) ||
            request.slippageBps < 0 ||
            request.slippageBps > configuredSlippageCap
          ) {
            return yield* Effect.fail(
              swapValidationError(
                "quote",
                "slippage_exceeded",
                `Swap slippage ${request.slippageBps}bps exceeds ${configuredSlippageCap}bps`,
              ),
            );
          }
          const response = yield* Effect.tryPromise({
            try: () =>
              jupiterFetch(
                `https://api.jup.ag/swap/v1/quote?inputMint=${encodeURIComponent(request.inputMint)}&outputMint=${encodeURIComponent(request.outputMint)}&amount=${request.amountAtomic.toString()}&slippageBps=${request.slippageBps}&asLegacyTransaction=false`,
                { headers: jupiterHeaders(), signal: AbortSignal.timeout(10_000) },
                request.jupiterLane === "advisory" ? "advisory" : "execution",
              ),
            // Preserve the transport text on the message: the default
            // tryPromise wrapper ("An error occurred in Effect.tryPromise")
            // hid `fetch failed`/`aborted` from settlement retry
            // classification, terminalizing an unexpired job.
            catch: (cause) =>
              new SwapQuoteError({
                message: `Jupiter quote request failed: ${
                  cause instanceof Error ? cause.message : String(cause)
                }`,
                cause,
              }),
          });
          if (!response.ok) {
            return yield* Effect.fail(
              new SwapQuoteError({ message: `Jupiter quote failed: ${response.status}` }),
            );
          }
          const payload = yield* Effect.tryPromise(() =>
            // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
            response.json().then((body) => body as JsonValue),
          );
          const quote = yield* validateQuotePayload(request, payload, Date.now());
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          quotedByRawPayload.set(quote.rawQuote as object, quote);
          return quote;
        });
      }

      function decodeAndSignSwapTransaction(transactionBase64: string): Effect.Effect<
        {
          readonly transactionBase64: string;
          readonly transactionFormat: "legacy" | "versioned";
          readonly lastValidBlockHeight?: number;
        },
        SwapValidationError
      > {
        // oxlint-disable-next-line complexity -- decode/verification/guard branches for legacy and versioned payloads.
        return Effect.gen(function* () {
          const activeWallet = wallet;
          if (!activeWallet) {
            return yield* Effect.fail(
              swapValidationError("prepare", "malformed_payload", "No wallet configured"),
            );
          }
          const normalized = transactionBase64.replace(/\s/g, "");
          const bytes = Buffer.from(normalized, "base64");
          if (
            bytes.length === 0 ||
            bytes.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")
          ) {
            return yield* Effect.fail(
              swapValidationError(
                "prepare",
                "malformed_payload",
                "Jupiter returned an invalid transaction payload",
                new Error("Invalid base64 transaction"),
              ),
            );
          }
          let legacy: Transaction | null = null;
          let legacyError: Error | null = null;
          try {
            legacy = Transaction.from(bytes);
          } catch (err) {
            legacyError = err instanceof Error ? err : new Error(String(err));
          }
          if (legacy !== null) {
            const verification = verifyRemoteSwapTransaction(legacy, activeWallet.publicKey);
            if (!verification.ok) {
              const reasons = verification.reasons.join("; ");
              logger.warn("Rejected remote Jupiter swap transaction", {
                stage: "prepare",
                reasons: verification.reasons,
              });
              return yield* Effect.fail(
                swapValidationError(
                  "prepare",
                  "malformed_payload",
                  `Jupiter swap transaction failed verification: ${reasons}`,
                ),
              );
            }
            applyLegacyTransactionGuards(legacy, false, true);
            legacy.sign(activeWallet);
            return {
              transactionBase64: legacy.serialize().toString("base64"),
              transactionFormat: "legacy" as const,
            };
          }
          const versionedResult = yield* Effect.result(
            Effect.try({
              try: () => VersionedTransaction.deserialize(bytes),
              catch: (versionedError) =>
                swapValidationError(
                  "prepare",
                  "malformed_payload",
                  "Unsupported Solana transaction payload",
                  new AggregateError(
                    [legacyError, versionedError],
                    "Unsupported Solana transaction payload",
                  ),
                ),
            }),
          );
          if (versionedResult._tag === "Failure") {
            return yield* Effect.fail(versionedResult.failure);
          }
          const versioned = versionedResult.success;
          const verification = verifyRemoteSwapTransaction(versioned, activeWallet.publicKey);
          if (!verification.ok) {
            const reasons = verification.reasons.join("; ");
            logger.warn("Rejected remote Jupiter swap transaction", {
              stage: "prepare",
              reasons: verification.reasons,
            });
            return yield* Effect.fail(
              swapValidationError(
                "prepare",
                "malformed_payload",
                `Jupiter swap transaction failed verification: ${reasons}`,
              ),
            );
          }
          const guardedVersioned = yield* Effect.try({
            try: () =>
              applyVersionedTransactionGuards(versioned, false, true, {
                outboundGuardsEnabled,
                jitoDontFrontEnabled,
                priorityFee: priorityFeeSelection(false),
              }),
            catch: (cause) => {
              // Fail closed: a transaction that cannot carry the requested Jito
              // don't-front marker is NEVER signed and submitted unmarked.
              const message =
                cause instanceof OutboundGuardError
                  ? cause.message
                  : cause instanceof Error
                    ? cause.message
                    : "Outbound swap guards failed";
              logger.error(message, { stage: "prepare" });
              return swapValidationError("prepare", "malformed_payload", message, cause);
            },
          });
          guardedVersioned.sign([activeWallet]);
          return {
            transactionBase64: Buffer.from(guardedVersioned.serialize()).toString("base64"),
            transactionFormat: "versioned" as const,
          };
        });
      }

      function prepareSwap(quote: SwapQuote): Effect.Effect<PreparedSwap, Error> {
        return Effect.gen(function* () {
          const activeWallet = wallet;
          if (!activeWallet) {
            return yield* Effect.fail(new AdapterError({ message: "No wallet configured" }));
          }
          yield* ensureFreshQuote(quote, "prepare");
          yield* validateQuotePayload(quote.request, quote.rawQuote, quote.quotedAt);
          const response = yield* Effect.tryPromise(() =>
            jupiterFetch("https://api.jup.ag/swap/v1/swap", {
              method: "POST",
              headers: jupiterHeaders(),
              body: JSON.stringify({
                quoteResponse: quote.rawQuote,
                userPublicKey: activeWallet.publicKey.toBase58(),
                wrapAndUnwrapSol: true,
                asLegacyTransaction: false,
                dynamicComputeUnitLimit: true,
              }),
              signal: AbortSignal.timeout(10_000),
            }),
          );
          if (!response.ok) {
            return yield* Effect.fail(
              new AdapterError({ message: `Jupiter swap build failed: ${response.status}` }),
            );
          }
          const payload = yield* Effect.tryPromise(() => response.json());
          if (!isObject(payload) || !isStringValue(payload.swapTransaction)) {
            return yield* Effect.fail(
              swapValidationError(
                "prepare",
                "malformed_payload",
                "Jupiter swap: no transaction returned",
              ),
            );
          }
          const signed = yield* decodeAndSignSwapTransaction(payload.swapTransaction);
          const lastValidBlockHeight = parsePositiveIntegerField(payload.lastValidBlockHeight);
          const preparedAt = Date.now();
          prunePreparedState(preparedAt);
          preparedTransactions.set(signed.transactionBase64, preparedAt);
          trimOldestCacheEntries(preparedTransactions, 5000);
          return {
            quote,
            ...signed,
            preparedAt,
            ...(lastValidBlockHeight !== undefined ? { lastValidBlockHeight } : undefined),
          };
        });
      }

      function decodePreparedTransaction(
        prepared: PreparedSwap,
      ): Transaction | VersionedTransaction {
        const bytes = Buffer.from(prepared.transactionBase64, "base64");
        return prepared.transactionFormat === "legacy"
          ? Transaction.from(bytes)
          : VersionedTransaction.deserialize(bytes);
      }

      function simulateSwap(prepared: PreparedSwap): Effect.Effect<SwapSimulation, Error> {
        // oxlint-disable-next-line complexity -- freshness + simulation + optional balance delta checks.
        return Effect.gen(function* () {
          yield* ensureFreshQuote(prepared.quote, "simulate");
          if (!preparedTransactions.has(prepared.transactionBase64)) {
            return yield* Effect.fail(
              swapValidationError(
                "simulate",
                "malformed_payload",
                "Swap transaction was not prepared by this adapter",
              ),
            );
          }
          const transaction = yield* Effect.try({
            try: () => decodePreparedTransaction(prepared),
            catch: (cause) =>
              swapValidationError(
                "simulate",
                "malformed_payload",
                "Prepared swap transaction cannot be decoded",
                cause,
              ),
          });
          const activeWallet = wallet;
          if (!activeWallet) {
            return yield* Effect.fail(new AdapterError({ message: "No wallet configured" }));
          }
          const simulation =
            transaction instanceof VersionedTransaction
              ? yield* rpcCall((conn) => conn.simulateTransaction(transaction))
              : yield* rpcCall((conn) => conn.simulateTransaction(transaction));
          if (simulation.value.err !== null) {
            return yield* Effect.fail(
              swapValidationError(
                "simulate",
                "simulation_failed",
                "Swap simulation failed",
                simulation.value.err,
              ),
            );
          }
          // SAFETY: RPC simulateTransaction responses may carry optional pre/post balance metadata beyond the SDK type; fields are optional.
          const simulatedValue = simulation.value as typeof simulation.value & {
            readonly preBalances?: ReadonlyArray<number> | null;
            readonly postBalances?: ReadonlyArray<number> | null;
            readonly preTokenBalances?: ReadonlyArray<{
              readonly mint: string;
              readonly owner?: string | null;
              readonly uiTokenAmount?: { readonly amount?: string } | null;
            }> | null;
            readonly postTokenBalances?: ReadonlyArray<{
              readonly mint: string;
              readonly owner?: string | null;
              readonly uiTokenAmount?: { readonly amount?: string } | null;
            }> | null;
            readonly fee?: number | null;
          };
          const deltaCheck = verifySimulatedSwapDeltas({
            walletAddress: activeWallet.publicKey.toBase58(),
            inputMint: prepared.quote.request.inputMint,
            outputMint: prepared.quote.request.outputMint,
            expectedInputAtomic: prepared.quote.request.amountAtomic,
            minimumOutAmountAtomic: prepared.quote.minimumOutAmountAtomic,
            metadata: {
              preBalances: simulatedValue.preBalances ?? null,
              postBalances: simulatedValue.postBalances ?? null,
              preTokenBalances: simulatedValue.preTokenBalances ?? null,
              postTokenBalances: simulatedValue.postTokenBalances ?? null,
              fee: simulatedValue.fee ?? null,
            },
          });
          if (!deltaCheck.ok) {
            return yield* Effect.fail(
              swapValidationError(
                "simulate",
                "simulation_failed",
                `Swap simulation balance check failed: ${deltaCheck.reasons.join("; ")}`,
              ),
            );
          }
          const simulatedAt = Date.now();
          prunePreparedState(simulatedAt);
          simulatedTransactions.set(prepared.transactionBase64, simulatedAt);
          trimOldestCacheEntries(simulatedTransactions, 5000);
          return {
            successful: true,
            logs: simulation.value.logs ?? [],
            unitsConsumed: simulation.value.unitsConsumed ?? null,
          };
        });
      }

      function submitSwap(
        prepared: PreparedSwap,
        onBroadcast?: (signature: string) => Effect.Effect<void, Error>,
      ): Effect.Effect<string, Error> {
        return Effect.gen(function* () {
          yield* ensureFreshQuote(prepared.quote, "submit");
          prunePreparedState(Date.now());
          if (!simulatedTransactions.delete(prepared.transactionBase64)) {
            return yield* Effect.fail(
              swapValidationError(
                "submit",
                "simulation_required",
                "Swap must pass simulation before submission",
              ),
            );
          }
          preparedTransactions.delete(prepared.transactionBase64);
          const transaction = yield* Effect.try({
            try: () => decodePreparedTransaction(prepared),
            catch: (cause) =>
              swapValidationError(
                "submit",
                "malformed_payload",
                "Prepared swap transaction cannot be decoded",
                cause,
              ),
          });
          // Capture the signature BEFORE sending: a lost send response means
          // the provider may have received and forwarded these bytes, so the
          // swap must stay unresolved (with its real signature) instead of
          // being recorded as a definite non-conversion.
          const knownSignature = signedTransactionSignature(transaction);
          const signature = yield* sendRawTransaction(transaction.serialize(), {
            skipPreflight: false,
            preflightCommitment: "confirmed",
          }).pipe(
            Effect.catch((err) =>
              knownSignature !== null && isAmbiguousSendFailure(err)
                ? Effect.fail(
                    new TxUnresolvedError({
                      message: `Swap ${knownSignature} send response lost — it may still land; do not resubmit a replacement`,
                      signature: knownSignature,
                      cause: err,
                    }),
                  )
                : Effect.fail(err),
            ),
          );
          if (onBroadcast) yield* onBroadcast(signature);
          const confirmation = yield* confirmSignatureHttp(
            signature,
            prepared.lastValidBlockHeight,
          ).pipe(
            Effect.ensuring(invalidateBalanceCaches),
            Effect.catch((err) => Effect.fail(unresolvedOnConfirmFailure(signature, err))),
          );
          if (confirmation.value.err !== null) {
            const txError = confirmation.value.err;
            // Solana confirmations report string / structured TransactionError
            // values, not Errors — the channel promises Error, so normalize.
            const txErrorTag = Object.prototype.toString.call(txError);
            // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
            const message =
              txErrorTag === STRING_TAG
                ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
                  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
                  (txError as string)
                : // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                  txErrorTag === OBJECT_TAG && "message" in (txError as object)
                  ? // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                    String((txError as { message: unknown }).message)
                  : // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
                    String(txError as unknown);
            return yield* Effect.fail(new Error(message, { cause: txError }));
          }
          return signature;
        });
      }

      function getSwapStatus(signature: string): Effect.Effect<SwapStatus, Error> {
        return Effect.gen(function* () {
          const response = yield* rpcCall((conn) =>
            conn.getSignatureStatuses([signature], { searchTransactionHistory: true }),
          );
          const status = response.value[0];
          if (!status) return { state: "not_found", error: null };
          if (status.err !== null) {
            return { state: "failed", error: JSON.stringify(status.err) };
          }
          switch (status.confirmationStatus) {
            case "finalized":
              return { state: "finalized", error: null };
            case "confirmed":
              return { state: "confirmed", error: null };
            case "processed":
            case null:
            case undefined:
              return { state: "processed", error: null };
          }
          return { state: "processed", error: null };
        });
      }

      function fetchConfirmedTransaction(signature: string) {
        return rpcCall((conn) =>
          conn.getTransaction(signature, {
            commitment: "confirmed",
            maxSupportedTransactionVersion: 0,
          }),
        );
      }

      function getConfirmedSwapOutput(
        signature: string,
      ): Effect.Effect<{ outputAtomic: bigint; feeAtomic: bigint } | null, Error> {
        return Effect.gen(function* () {
          if (!wallet) return null;
          const walletKey = wallet.publicKey;
          const response = yield* fetchConfirmedTransaction(signature);
          if (!response || !response.meta) return null;

          const message = response.transaction.message;
          const accountKeys =
            message.version === 0
              ? message.getAccountKeys({
                  accountKeysFromLookups: response.meta.loadedAddresses ?? null,
                })
              : message.getAccountKeys();
          const walletIndex = findWalletKeyIndex(
            accountKeys.length,
            (index) => accountKeys.get(index),
            walletKey,
          );
          if (walletIndex === -1) return null;
          return computeSwapOutputAtomic(
            response.meta.preBalances[walletIndex],
            response.meta.postBalances[walletIndex],
            response.meta.fee,
          );
        }).pipe(Effect.catch(() => Effect.succeed(null)));
      }

      /**
       * On-chain tx fee (`meta.fee`, incl. priority fee) for a confirmed swap,
       * independent of the wallet's native-SOL delta. Entry-prep swaps spend
       * SOL or USDC to BUY pool tokens, so their native balance always
       * decreases (input and/or fee) — `getConfirmedSwapOutput` rejects that
       * non-positive delta and returns null, which made every prep swap's
       * `feeUsd` null and poisoned entry overhead to NULL on every funded
       * entry. Settlement swaps still use `getConfirmedSwapOutput` (they
       * output SOL, positive delta).
       */
      function getConfirmedSwapFee(
        signature: string,
      ): Effect.Effect<{ feeAtomic: bigint } | null, Error> {
        return Effect.gen(function* () {
          if (!wallet) return null;
          const response = yield* fetchConfirmedTransaction(signature);
          if (!response || !response.meta) return null;
          const fee = response.meta.fee;
          if (!Number.isFinite(fee) || fee < 0) return null;
          return { feeAtomic: BigInt(Math.trunc(fee)) };
        }).pipe(Effect.catch(() => Effect.succeed(null)));
      }

      /**
       * Destination-mint amount actually received by a confirmed swap, from the
       * transaction's balance deltas — NEVER the quote. A confirmed swap can
       * deliver less than `outAmount` up to the executed slippage cap, so
       * recording the quote overstates converted proceeds (and the fee-harvest
       * shortfall identity then understates the real loss). Native SOL uses the
       * wallet's lamport delta (the swap unwraps wSOL), token outputs use the
       * wallet's pre/post token-balance totals. Any unreadable component yields
       * null: the leg keeps its signature and its valuation stays unbooked.
       */
      function getConfirmedSwapTokenOutput(
        signature: string,
        mint: string,
      ): Effect.Effect<bigint | null, never> {
        if (!wallet) return Effect.succeed(null);
        return confirmedSwapTokenOutputEffect({
          fetchTransaction: fetchConfirmedTransaction,
          walletKey: wallet.publicKey,
          signature,
          mint,
        });
      }

      function quoteSwapUSDCForToken(
        outputMint: string,
        amountAtomic: bigint,
      ): Effect.Effect<JsonValue, Error> {
        if (!wallet) return Effect.fail(new AdapterError({ message: "No wallet configured" }));
        return quoteSwap({
          inputMint: USDC_MINT,
          outputMint,
          amountAtomic,
          slippageBps: Math.min(config.maxSwapSlippageBps ?? 50, 50),
        }).pipe(Effect.map((quote) => quote.rawQuote));
      }

      function quoteSwapToken(
        inputMint: string,
        outputMint: string,
        amountAtomic: bigint,
      ): Effect.Effect<JsonValue, Error> {
        return quoteSwap({
          inputMint,
          outputMint,
          amountAtomic,
          slippageBps: Math.min(config.maxSwapSlippageBps ?? 50, 50),
        }).pipe(Effect.map((quote) => quote.rawQuote));
      }

      function executeValidatedQuote(quote: SwapQuote): Effect.Effect<string, Error> {
        return Effect.gen(function* () {
          const prepared = yield* prepareSwap(quote);
          yield* simulateSwap(prepared);
          return yield* submitSwap(prepared);
        });
      }

      function swapUSDCForToken(
        outputMint: string,
        amountAtomic: bigint,
        prefetchedQuote?: JsonValue,
      ): Effect.Effect<string, Error> {
        return Effect.gen(function* () {
          if (amountAtomic <= 0n) {
            return yield* Effect.fail(
              new AdapterError({
                message: `Cannot swap USDC for non-positive amount: ${amountAtomic.toString()}`,
              }),
            );
          }
          const rawQuote =
            prefetchedQuote ?? (yield* quoteSwapUSDCForToken(outputMint, amountAtomic));
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          const quote = quotedByRawPayload.get(rawQuote as object);
          if (
            !quote ||
            quote.request.inputMint !== USDC_MINT ||
            quote.request.outputMint !== outputMint ||
            quote.request.amountAtomic !== amountAtomic
          ) {
            return yield* Effect.fail(
              new AdapterError({
                message: `Jupiter quote does not match request: outputMint=${outputMint}, amount=${amountAtomic.toString()}`,
              }),
            );
          }
          return yield* executeValidatedQuote(quote);
        });
      }

      function swapToken(
        inputMint: string,
        outputMint: string,
        amountAtomic: bigint,
        quoteData?: JsonValue,
      ): Effect.Effect<string, Error> {
        return Effect.gen(function* () {
          const rawQuote =
            quoteData ?? (yield* quoteSwapToken(inputMint, outputMint, amountAtomic));
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          const quote = quotedByRawPayload.get(rawQuote as object);
          if (!quote) {
            return yield* Effect.fail(
              new AdapterError({ message: "Validated Jupiter quote is unavailable or stale" }),
            );
          }
          if (
            quote.request.inputMint !== inputMint ||
            quote.request.outputMint !== outputMint ||
            quote.request.amountAtomic !== amountAtomic
          ) {
            return yield* Effect.fail(
              new AdapterError({
                message: `Jupiter quote does not match request: inputMint=${inputMint}, outputMint=${outputMint}, amount=${amountAtomic.toString()}`,
              }),
            );
          }
          return yield* executeValidatedQuote(quote);
        });
      }

      // ─── Pool stats ────────────────────────────────────────────────────────

      function sendInstructions(
        instructions: ReadonlyArray<TransactionInstruction>,
      ): Effect.Effect<string, Error> {
        return Effect.gen(function* () {
          if (!wallet) {
            return yield* Effect.fail(new AdapterError({ message: "No wallet configured" }));
          }
          const tx = new Transaction();
          tx.add(...instructions);
          const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
            conn.getLatestBlockhash(),
          );
          tx.feePayer = wallet.publicKey;
          tx.recentBlockhash = blockhash;
          applyLegacyTransactionGuards(tx, false, false);
          tx.sign(wallet);

          const signature = yield* sendRawTransaction(tx.serialize(), {
            skipPreflight: false,
            preflightCommitment: "confirmed",
          });
          yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
          return signature;
        });
      }

      // ─── Pool stats ────────────────────────────────────────────────────────

      function fetchPoolStats(
        poolAddress: string,
      ): Effect.Effect<
        { tvlUsd: number; volume24hUsd: number; fees24hUsd: number; apr: number },
        Error
      > {
        return Effect.gen(function* () {
          const meta = yield* getPoolImmutableMeta(poolAddress);
          const tokenXMint = meta.tokenXMint;
          const tokenYMint = meta.tokenYMint;

          const [tokenXMeta, tokenYMeta] = yield* Effect.all([
            getTokenMeta(tokenXMint),
            getTokenMeta(tokenYMint),
          ]);
          const tokenXDecimals = tokenXMeta.decimals;
          const tokenYDecimals = tokenYMeta.decimals;

          const [balX, balY] = yield* Effect.all([
            rpcCall((conn) => conn.getTokenAccountBalance(new PublicKey(meta.reserveX))),
            rpcCall((conn) => conn.getTokenAccountBalance(new PublicKey(meta.reserveY))),
          ]);

          const reserveX = Number(balX.value.amount) / Math.pow(10, tokenXDecimals);
          const reserveY = Number(balY.value.amount) / Math.pow(10, tokenYDecimals);

          const prices = yield* fetchTokenPrices([tokenXMint, tokenYMint]);
          const priceX = prices[tokenXMint] || 0;
          const priceY = prices[tokenYMint] || 0;

          const tvlUsd = reserveX * priceX + reserveY * priceY;
          const binStep = meta.binStep;
          const turnoverRate = 0.3 + (binStep / 100) * 0.5;
          const estimatedVolume24h = tvlUsd * turnoverRate;
          const feeRate = meta.baseFeeRate ?? 0.0025 + binStep / 10000;
          const fees24hUsd = estimatedVolume24h * feeRate;
          const apr = tvlUsd > 0 ? ((fees24hUsd * 365) / tvlUsd) * 100 : 0;

          return { tvlUsd, volume24hUsd: estimatedVolume24h, fees24hUsd, apr };
        }).pipe(
          Effect.catch(() => Effect.succeed({ tvlUsd: 0, volume24hUsd: 0, fees24hUsd: 0, apr: 0 })),
        );
      }

      function entryPriceMints(
        tokenX: string,
        tokenY: string,
        forceSingleSided?: EntrySingleSidedSide,
      ): string[] {
        if (forceSingleSided === "x") return [tokenX];
        if (forceSingleSided === "y") return [tokenY];
        return [tokenX, tokenY];
      }

      function entryPricesUsable(
        priceX: number,
        priceY: number,
        forceSingleSided?: EntrySingleSidedSide,
      ): boolean {
        const xOk = forceSingleSided === "y" || priceX > 0;
        const yOk = forceSingleSided === "x" || priceY > 0;
        return xOk && yOk;
      }

      function missingEntryPriceLabel(
        tokenX: string,
        tokenY: string,
        priceX: number,
        priceY: number,
        forceSingleSided?: EntrySingleSidedSide,
      ): string {
        if (forceSingleSided === "x") return `${tokenX}=${priceX}`;
        if (forceSingleSided === "y") return `${tokenY}=${priceY}`;
        return `${tokenX}=${priceX}, ${tokenY}=${priceY}`;
      }

      /** Fetch and validate entry-leg prices (forced single-sided skips the unused leg). */
      function fetchEntryPrices(
        poolAddress: string,
        tokenX: string,
        tokenY: string,
        forceSingleSided?: EntrySingleSidedSide,
      ): Effect.Effect<{ priceX: number; priceY: number }, Error> {
        return Effect.gen(function* () {
          const prices = yield* fetchTokenPrices(entryPriceMints(tokenX, tokenY, forceSingleSided));
          const priceX = forceSingleSided === "y" ? 0 : (prices[tokenX] ?? 0);
          const priceY = forceSingleSided === "x" ? 0 : (prices[tokenY] ?? 0);
          if (!entryPricesUsable(priceX, priceY, forceSingleSided)) {
            const missing = missingEntryPriceLabel(
              tokenX,
              tokenY,
              priceX,
              priceY,
              forceSingleSided,
            );
            return yield* Effect.fail(
              new AdapterError({
                message: `Could not fetch token prices for ${tokenX} and ${tokenY} (${missing})`,
                poolAddress,
              }),
            );
          }
          return { priceX, priceY };
        });
      }

      /** Read entry-leg balances plus native SOL when a leg needs it. */
      function readEntryBalances(
        tokenX: string,
        tokenY: string,
        forceSingleSided?: EntrySingleSidedSide,
      ): Effect.Effect<
        { balanceX: bigint; balanceY: bigint; nativeSolBalance: bigint | undefined },
        Error
      > {
        return Effect.gen(function* () {
          const balanceX = forceSingleSided === "y" ? 0n : yield* readTokenBalance(tokenX);
          const balanceY = forceSingleSided === "x" ? 0n : yield* readTokenBalance(tokenY);
          const needNativeSol =
            (forceSingleSided !== "y" && tokenX === SOL_MINT) ||
            (forceSingleSided !== "x" && tokenY === SOL_MINT);
          const nativeSolBalance = needNativeSol ? yield* readNativeSolBalance() : undefined;
          return { balanceX, balanceY, nativeSolBalance };
        });
      }

      // capSolLegForGas lives at module scope (shared gas-reserve cap).

      /** Resolve entry-leg decimals (forced single-sided skips the unused leg metadata). */
      function resolveEntryDecimals(
        tokenX: string,
        tokenY: string,
        forceSingleSided?: EntrySingleSidedSide,
      ): Effect.Effect<{ tokenXDecimals: number; tokenYDecimals: number }, Error> {
        return Effect.gen(function* () {
          const tokenXDecimals =
            forceSingleSided === "y"
              ? 0
              : yield* getTokenMeta(tokenX).pipe(Effect.map((m) => m.decimals));
          const tokenYDecimals =
            forceSingleSided === "x"
              ? 0
              : yield* getTokenMeta(tokenY).pipe(Effect.map((m) => m.decimals));
          return { tokenXDecimals, tokenYDecimals };
        });
      }

      /** Announce which deposit path the entry takes (forced single-sided vs two-sided). */
      function logEntryDepositMode(
        poolAddress: string,
        poolTokenX: string,
        poolTokenY: string,
        depositMode: EntryDepositMode,
        depositXAtomic: bigint,
        depositYAtomic: bigint,
        positionSizeUsd: number,
        forceSingleSided?: EntrySingleSidedSide,
      ): void {
        if (forceSingleSided !== undefined) {
          logger.info("Runner forced single-sided entry: full size in one leg", {
            pool: poolAddress,
            side: forceSingleSided,
            mint: forceSingleSided === "x" ? poolTokenX : poolTokenY,
            amountAtomic: (forceSingleSided === "x" ? depositXAtomic : depositYAtomic).toString(),
          });
        } else if (depositMode !== "two-sided") {
          logger.info("Single-sided entry: depositing the full size in the held leg", {
            pool: poolAddress,
            depositMode,
            amountUsd: positionSizeUsd,
          });
        }
      }

      /**
       * Build the SDK deposit strategy. The decision loop resolves `auto`
       * per pool and passes a concrete shape; a bare `auto` config reaches
       * the adapter only from direct calls without volatility context,
       * where spot is the safe default.
       */
      function buildEntryStrategy(
        lowerBinId: number,
        upperBinId: number,
        strategySpecOption: EntryStrategySpec | undefined,
        singleSidedX: boolean | undefined,
      ): StrategyParameters {
        const strategySpec =
          strategySpecOption ??
          (config.entryStrategyType === "auto" ? "spot" : config.entryStrategyType);
        return {
          minBinId: lowerBinId,
          maxBinId: upperBinId,
          strategyType: toSdkStrategyType(strategySpec),
          ...(singleSidedX !== undefined ? { singleSidedX } : undefined),
        };
      }

      function reapEmptyPosition(
        dlmm: MeteoraDlmmClient,
        position: MeteoraDlmmPosition,
        positionPubkeyStr: string,
      ) {
        return Effect.gen(function* () {
          const owner = wallet!.publicKey;
          const closeTx = yield* Effect.tryPromise(() =>
            dlmm.closePositionIfEmpty({ owner, position }),
          ).pipe(Effect.catch(() => Effect.succeed(null)));
          if (closeTx === null) return "empty-reap";
          try {
            const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
              conn.getLatestBlockhash(),
            );
            closeTx.feePayer = owner;
            closeTx.recentBlockhash = blockhash;
            applyLegacyTransactionGuards(closeTx, true, true);
            closeTx.sign(wallet!);
            const signature = yield* sendRawTransaction(closeTx.serialize(), {
              skipPreflight: false,
              preflightCommitment: "confirmed",
            });
            yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
            return signature;
          } catch (err) {
            // Rent reclaim is best-effort: the ledger reap must proceed
            // regardless. A failed close leaves the empty account on-chain
            // (rent-locked but inert); it carries no value, so subsequent
            // passes keep reaping without booking anything.
            logger.warn(
              `[exit] empty position ${positionPubkeyStr} — ledger reaped, account close failed: ${String(err)}`,
            );
            return "empty-reap";
          }
        });
      }

      interface FillVerification {
        readonly verdict: FillVerdict;
        readonly position: MeteoraDlmmPosition | null;
        readonly amounts: FilledAmounts | null;
      }

      type PositionRead =
        | {
            readonly position: MeteoraDlmmPosition;
            readonly amounts: FilledAmounts;
          }
        | { readonly error: string };

      function readPositionOnce(
        dlmm: MeteoraDlmmClient,
        positionPubkey: PublicKey,
      ): Effect.Effect<PositionRead, never> {
        return Effect.tryPromise(() => dlmm.getPosition(positionPubkey)).pipe(
          Effect.map((position) => ({
            position,
            amounts: {
              amountXAtomic: BigInt(position.positionData.totalXAmount.toString()),
              amountYAtomic: BigInt(position.positionData.totalYAmount.toString()),
            },
          })),
          Effect.catch((err) =>
            Effect.succeed({
              error: err instanceof Error ? err.message : String(err),
            }),
          ),
          Effect.timeoutOrElse({
            duration: RPC_REQUEST_TIMEOUT_MS,
            orElse: () => Effect.succeed({ error: "position read timeout" }),
          }),
        );
      }

      /**
       * Fresh-read fill proof after a confirmed entry/rebalance. A "filled"
       * verdict returns on the first good read; zero-fill / top-up-missing
       * verdicts repeat across the bounded attempts; reads that never succeed
       * return "unverified" and the caller proceeds fail-open with a warn.
       *
       * Attempts are spaced with backoff (field incident 2026-12-15): three
       * back-to-back reads inside ~100ms all hit the same post-confirm RPC
       * visibility lag, returned null, and booked a phantom 0/0 position
       * fail-open. Spacing the reads lets the freshly created account become
       * readable so zero-fill is proven and reaped immediately instead.
       */
      function verifyFilledAmounts(args: {
        readonly dlmm: MeteoraDlmmClient;
        readonly positionPubkey: PublicKey;
        readonly poolAddress: string;
        readonly preAmounts?: FilledAmounts | undefined;
        readonly topUp?: FilledAmounts | undefined;
      }): Effect.Effect<FillVerification, never> {
        return Effect.gen(function* () {
          let last: FillVerification = { verdict: "unverified", position: null, amounts: null };
          let lastError: string | null = null;
          for (let attempt = 0; attempt < FILL_VERIFY_MAX_READS; attempt += 1) {
            const read = yield* readPositionOnce(args.dlmm, args.positionPubkey);
            if ("error" in read) {
              lastError = read.error;
            } else {
              const verdict = classifyFilledAmounts({
                actual: read.amounts,
                preAmounts: args.preAmounts,
                topUp: args.topUp,
              });
              last = { verdict, position: read.position, amounts: read.amounts };
              if (verdict === "filled") return last;
            }
            const delayMs = FILL_VERIFY_RETRY_DELAYS_MS[attempt];
            if (delayMs !== undefined && attempt < FILL_VERIFY_MAX_READS - 1) {
              yield* Effect.sleep(delayMs);
            }
          }
          if (last.verdict === "unverified") {
            logger.warn(
              "[fill-verify] post-mutation position read unverified after retries — proceeding fail-open",
              {
                pool: args.poolAddress,
                position: args.positionPubkey.toBase58(),
                attempts: FILL_VERIFY_MAX_READS,
                lastError: lastError ?? "unknown",
              },
            );
          }
          return last;
        });
      }

      interface DeltaMint {
        readonly mint: string;
        readonly decimals: number;
      }

      interface WalletDeltaSnapshot {
        readonly held: ReadonlyMap<
          string,
          { readonly amountAtomic: bigint; readonly decimals: number }
        > | null;
        readonly nativeSol: bigint | null;
      }

      /**
       * Mints needed to measure one mutation's wallet delta. Native SOL is
       * always read (rent/fee); an SPL leg with a zero deposit cannot spend
       * that mint so the entry path does not touch its holdings.
       */
      function entrySnapshotMints(input: {
        readonly tokenXMint: string;
        readonly tokenYMint: string;
        readonly decimalsX: number;
        readonly decimalsY: number;
        readonly depositXAtomic: string;
        readonly depositYAtomic: string;
      }): DeltaMint[] {
        const mints: DeltaMint[] = [];
        if (input.tokenXMint !== SOL_MINT && !depositAtomicNormalizesToZero(input.depositXAtomic)) {
          mints.push({ mint: input.tokenXMint, decimals: input.decimalsX });
        }
        if (input.tokenYMint !== SOL_MINT && !depositAtomicNormalizesToZero(input.depositYAtomic)) {
          mints.push({ mint: input.tokenYMint, decimals: input.decimalsY });
        }
        return mints;
      }

      function exitSnapshotMints(
        tokenXMint: string,
        tokenYMint: string,
        decimalsX: number,
        decimalsY: number,
      ): DeltaMint[] {
        const mints: DeltaMint[] = [];
        if (tokenXMint !== SOL_MINT) mints.push({ mint: tokenXMint, decimals: decimalsX });
        if (tokenYMint !== SOL_MINT && tokenYMint !== tokenXMint) {
          mints.push({ mint: tokenYMint, decimals: decimalsY });
        }
        return mints;
      }

      /**
       * Bounded extra retry for post-close wallet-delta reads when a burst of
       * 429s outlasts the single inner RPC retry. Deliberately retries ONLY
       * rate-limit errors (not generic timeouts/transport failures): a dead
       * endpoint must fail open once without burning the circuit breaker.
       */
      function retryDeltaReadOnRateLimit<T>(
        effect: Effect.Effect<T, Error>,
      ): Effect.Effect<T, Error> {
        const attempt = (attemptNumber: number): Effect.Effect<T, Error> =>
          effect.pipe(
            Effect.catch((err) => {
              if (
                attemptNumber >= DELTA_SNAPSHOT_RATE_LIMIT_MAX_RETRIES ||
                !isRateLimitError(err)
              ) {
                return Effect.fail(err);
              }
              const delay = Math.min(
                DELTA_SNAPSHOT_RATE_LIMIT_MAX_DELAY_MS,
                DELTA_SNAPSHOT_RATE_LIMIT_BASE_DELAY_MS * 2 ** attemptNumber,
              );
              return Effect.sleep(delay).pipe(
                Effect.andThen(Effect.suspend(() => attempt(attemptNumber + 1))),
              );
            }),
          );
        return Effect.suspend(() => attempt(0));
      }

      /**
       * Fresh wallet delta snapshot for entry/exit accounting: ONLY the
       * relevant non-SOL pool mints (both token programs) + a FORCED native
       * SOL read. Each branch has its own deadline and failure fallback so a
       * slow SPL/mint read can never null out a native-SOL delta (and vice
       * versa). It never serves the cached wallet snapshot, balance caches,
       * or the degraded SOL-only holdings map — a pre-tx cache value served
       * post-tx would measure an exact-zero delta (field FAUCAT/SOL) and new
       * mint decimals / full-holdings failures previously timed out inside
       * the old 2s pre-close wrapper, nulling single-sided-Y entry overhead.
       */
      function readWalletDeltaSnapshot(
        mints: ReadonlyArray<DeltaMint>,
      ): Effect.Effect<WalletDeltaSnapshot, never> {
        const uniqueMints = mints.filter(
          (entry, index) => mints.findIndex((other) => other.mint === entry.mint) === index,
        );
        const nativeSolEffect = retryDeltaReadOnRateLimit(
          readNativeSolBalance({ force: true, deltaRetry: true }),
        ).pipe(
          Effect.map((value): bigint | null => value),
          Effect.catch(() => Effect.succeed(null)),
          Effect.timeoutOrElse({
            duration: 20_000,
            orElse: () => Effect.succeed(null),
          }),
        );
        const heldEffect: Effect.Effect<
          ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }> | null,
          never
        > =
          uniqueMints.length === 0
            ? Effect.succeed(
                new Map<string, { readonly amountAtomic: bigint; readonly decimals: number }>(),
              )
            : Effect.all(
                uniqueMints.map((entry) =>
                  retryDeltaReadOnRateLimit(
                    readTokenBalanceOnChain(new PublicKey(entry.mint), true),
                  ).pipe(
                    Effect.map(
                      (amountAtomic) =>
                        [entry.mint, { amountAtomic, decimals: entry.decimals }] as const,
                    ),
                  ),
                ),
                { concurrency: "unbounded" },
              ).pipe(
                Effect.map(
                  (entries) =>
                    new Map<string, { readonly amountAtomic: bigint; readonly decimals: number }>(
                      entries,
                    ),
                ),
                Effect.catch(() => Effect.succeed(null)),
                Effect.timeoutOrElse({
                  duration: 20_000,
                  orElse: () => Effect.succeed(null),
                }),
              );
        return Effect.all(
          { held: heldEffect, nativeSol: nativeSolEffect },
          { concurrency: "unbounded" },
        );
      }

      /** Bounded retries for a post-entry wallet snapshot that reads stale
       *  (zero/negative spend on a used leg immediately after confirmation). */
      const ENTRY_OVERHEAD_SNAPSHOT_MAX_ATTEMPTS = 3;
      const ENTRY_OVERHEAD_SNAPSHOT_RETRY_DELAY_MS = 100;

      interface EntrySnapshotRetryInput {
        readonly before: WalletDeltaSnapshot;
        readonly tokenXMint: string;
        readonly tokenYMint: string;
        readonly depositXAtomic: string;
        readonly depositYAtomic: string;
      }

      function usedNonSolEntryMints(input: EntrySnapshotRetryInput): Array<string> {
        const mints = new Set<string>();
        const consider = (mint: string, depositAtomic: string) => {
          if (mint !== SOL_MINT && !depositAtomicNormalizesToZero(depositAtomic)) mints.add(mint);
        };
        consider(input.tokenXMint, input.depositXAtomic);
        consider(input.tokenYMint, input.depositYAtomic);
        return [...mints];
      }

      function heldAmountFor(
        held: ReadonlyMap<
          string,
          { readonly amountAtomic: bigint; readonly decimals: number }
        > | null,
        mint: string,
      ): bigint {
        return held?.get(mint)?.amountAtomic ?? 0n;
      }

      function entrySnapshotHeldNeedsRetry(
        input: EntrySnapshotRetryInput,
        afterHeld: WalletDeltaSnapshot["held"],
      ): boolean {
        const mints = usedNonSolEntryMints(input);
        if (mints.length === 0) return false;
        if (input.before.held === null) return false;
        if (afterHeld === null) return true;
        return mints.some(
          (mint) => heldAmountFor(input.before.held, mint) - heldAmountFor(afterHeld, mint) <= 0n,
        );
      }

      /** True when the after-snapshot looks stale/unreadable on a used leg:
       *  a funded entry always debits native SOL (deposit leg and/or rent+fee)
       *  and every used SPL mint, so a null or non-positive gap is a failed
       *  delta read we can retry — never a real zero-spend entry. */
      function entrySnapshotNeedsRetry(
        input: EntrySnapshotRetryInput,
        after: WalletDeltaSnapshot,
      ): boolean {
        // Before-snapshot gaps cannot be repaired by re-reading after.
        if (input.before.nativeSol === null) return false;
        if (after.nativeSol === null) return true;
        if (input.before.nativeSol - after.nativeSol <= 0n) return true;
        return entrySnapshotHeldNeedsRetry(input, after.held);
      }

      /**
       * Entry cost basis measurement, symmetric with the exit's: one fresh
       * wallet delta snapshot after the confirmed entry, then the same delta
       * math. Extracted from `enterPosition` so the entry generator stays
       * within its complexity budget and this measurement has exactly one
       * place to be reviewed. A stale first post-entry read (RPC node behind
       * the confirmed tx → zero/negative spend on a used leg) is retried a
       * bounded number of times before giving up to an unmeasured overhead.
       */
      function measureEntryOverhead(input: {
        readonly before: WalletDeltaSnapshot;
        readonly tokenXMint: string;
        readonly tokenYMint: string;
        readonly decimalsX: number;
        readonly decimalsY: number;
        readonly priceX: number | undefined;
        readonly priceY: number | undefined;
        readonly depositXAtomic: string;
        readonly depositYAtomic: string;
        readonly positionPubKey: string;
      }) {
        return Effect.gen(function* () {
          const snapshotMints = entrySnapshotMints({
            tokenXMint: input.tokenXMint,
            tokenYMint: input.tokenYMint,
            decimalsX: input.decimalsX,
            decimalsY: input.decimalsY,
            depositXAtomic: input.depositXAtomic,
            depositYAtomic: input.depositYAtomic,
          });
          let after = yield* readWalletDeltaSnapshot(snapshotMints);
          for (
            let attempt = 1;
            attempt < ENTRY_OVERHEAD_SNAPSHOT_MAX_ATTEMPTS && entrySnapshotNeedsRetry(input, after);
            attempt++
          ) {
            yield* Effect.sleep(ENTRY_OVERHEAD_SNAPSHOT_RETRY_DELAY_MS);
            after = yield* readWalletDeltaSnapshot(snapshotMints);
          }
          // Rent is ALWAYS charged in SOL, so resolve SOL/USD even on a pool
          // with no SOL leg (rent/tx fee still enter overhead via the native
          // SOL delta). Missing price stays 0 → computeEntryOverheadUsd null.
          const solPriceUsd = yield* fetchTokenPrices([SOL_MINT], { useFallback: false }).pipe(
            Effect.map((prices) => prices[SOL_MINT] ?? 0),
            Effect.catch(() => Effect.succeed(0)),
          );
          const overhead = computeEntryOverheadUsd({
            beforeHeld: input.before.held,
            afterHeld: after.held,
            beforeNativeSol: input.before.nativeSol,
            afterNativeSol: after.nativeSol,
            tokenXMint: input.tokenXMint,
            tokenYMint: input.tokenYMint,
            decimalsX: input.decimalsX,
            decimalsY: input.decimalsY,
            priceX: input.priceX,
            priceY: input.priceY,
            solPriceUsd,
            depositXAtomic: input.depositXAtomic,
            depositYAtomic: input.depositYAtomic,
          });
          if (overhead === null) {
            logger.warn(
              `[entry] cost basis unmeasured for ${input.positionPubKey} — realized PnL on this position stays gross of rent`,
              {
                beforeNativeSolRead: input.before.nativeSol !== null,
                afterNativeSolRead: after.nativeSol !== null,
                beforeHeldRead: input.before.held !== null,
                afterHeldRead: after.held !== null,
                solPriceUsd,
              },
            );
          }
          return overhead;
        });
      }

      function broadcastCloseTransactions(
        txs: ReadonlyArray<Transaction>,
        positionPubKey: string,
        poolAddress: string,
      ) {
        return Effect.gen(function* () {
          const confirmedTxSignatures: string[] = [];
          let submittedTxSignature: string | null = null;
          let failedIndex: number | null = null;
          let stage: "send" | "confirm" = "send";
          let sendAttempted = false;
          return yield* Effect.gen(function* () {
            for (const [index, tx] of txs.entries()) {
              failedIndex = index;
              const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
                conn.getLatestBlockhash(),
              );
              const serialized = yield* Effect.try(() => {
                tx.feePayer = wallet!.publicKey;
                tx.recentBlockhash = blockhash;
                applyLegacyTransactionGuards(tx, true, true);
                tx.sign(wallet!);
                return tx.serialize();
              });
              sendAttempted = true;
              const signature = yield* sendRawTransaction(serialized, {
                skipPreflight: false,
                preflightCommitment: "confirmed",
              });
              submittedTxSignature = signature;
              stage = "confirm";
              yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
              confirmedTxSignatures.push(signature);
              submittedTxSignature = null;
            }
            return confirmedTxSignatures;
          }).pipe(
            Effect.catch((cause) =>
              Effect.fail(
                new PositionCloseError({
                  message: `Failed to close position: ${underlyingErrorMessage(cause)}`,
                  poolAddress,
                  positionPubKey,
                  outcome:
                    sendAttempted ||
                    confirmedTxSignatures.length > 0 ||
                    submittedTxSignature !== null
                      ? "unknown"
                      : "not_submitted",
                  stage,
                  confirmedTxSignatures,
                  submittedTxSignature,
                  failedIndex,
                  transactionCount: txs.length,
                  cause,
                }),
              ),
            ),
          );
        });
      }

      function priceSweptRewardSlot(slot: ExitRewardSlot, prices: TokenPriceMap) {
        return Effect.gen(function* () {
          const exactAtomic = slot.amountAtomic.toString();
          const amountAtomic = Number(exactAtomic);
          if (slot.mint === null) {
            const reward: ClaimedReward = { mint: "unknown", amountAtomic, amountUsd: null };
            const atomic: DirectLegAtomicLeg | null = null;
            return { reward, atomic };
          }
          const mint = slot.mint;
          const decimals = yield* getTokenMeta(mint).pipe(
            Effect.map((m) => m.decimals),
            Effect.catch(() => Effect.succeed(null)),
          );
          let atomic: DirectLegAtomicLeg | null = null;
          if (BigInt(exactAtomic) > 0n) {
            atomic =
              decimals !== null && Number.isInteger(decimals) && decimals >= 0
                ? { mint, amountAtomic: exactAtomic, decimals }
                : { mint, amountAtomic: exactAtomic };
          }
          const price = prices[mint];
          if (price === undefined || !Number.isFinite(price) || price <= 0 || decimals === null) {
            const reward: ClaimedReward = { mint, amountAtomic, amountUsd: null };
            return { reward, atomic };
          }
          const amountUsd = atomicToUnits(BigInt(slot.amountAtomic), decimals) * price;
          const reward: ClaimedReward = {
            mint,
            amountAtomic,
            amountUsd: finiteUsdOrNull(amountUsd),
          };
          return { reward, atomic };
        });
      }

      function priceSweptRewards(
        rewardSlots: ReadonlyArray<ExitRewardSlot>,
        prices: TokenPriceMap,
      ) {
        return Effect.gen(function* () {
          const sweptRewards: ClaimedReward[] = [];
          const rewardAtomics: DirectLegAtomicLeg[] = [];
          for (const slot of rewardSlots) {
            const priced = yield* priceSweptRewardSlot(slot, prices);
            sweptRewards.push(priced.reward);
            if (priced.atomic !== null) rewardAtomics.push(priced.atomic);
          }
          return { sweptRewards, rewardAtomics };
        });
      }

      function priceExitAccounting(
        dlmm: MeteoraDlmmClient,
        tokenXMint: string,
        tokenYMint: string,
        rewardSlots: ReadonlyArray<ExitRewardSlot>,
        withdrawnXAtomic: string,
        withdrawnYAtomic: string,
        pendingFeeXAtomic: string,
        pendingFeeYAtomic: string,
        directLeg: {
          readonly beforeNativeSol: bigint | null;
          readonly afterNativeSol: bigint | null;
          readonly solSnapshotAtomic: string;
          readonly withdrawnXMeasured: boolean;
          readonly withdrawnYMeasured: boolean;
          readonly solRewardAtomic: string;
        },
      ) {
        return Effect.gen(function* () {
          const decimalsX = dlmm.tokenX.mint.decimals;
          const decimalsY = dlmm.tokenY.mint.decimals;

          const priceMints = [
            tokenXMint,
            tokenYMint,
            SOL_MINT,
            ...rewardSlots.map((s) => s.mint).filter((m): m is string => m != null),
          ];
          // useFallback: false — the static stable-only fallback map must NOT pass
          // the all-or-nothing gate here, or a FABRICATED realized would be
          // booked instead of NULL. This batch prices the withdraw legs, the
          // pending-fee legs AND the swept-reward mints, so the opt-out covers
          // every ledger-booking input at once (mirrors the wallet path).
          const prices = yield* fetchTokenPrices(priceMints, { useFallback: false }).pipe(
            Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)),
          );

          const legs = priceExitLegs(
            withdrawnXAtomic,
            withdrawnYAtomic,
            pendingFeeXAtomic,
            pendingFeeYAtomic,
            decimalsX,
            decimalsY,
            prices[tokenXMint],
            prices[tokenYMint],
          );
          const pricedRewards = yield* priceSweptRewards(rewardSlots, prices);
          const sweptRewards = pricedRewards.sweptRewards;
          const sweptRewardAtomics = pricedRewards.rewardAtomics;
          const directLegProceedsUsd = computeDirectLegProceedsUsd({
            beforeNativeSol: directLeg.beforeNativeSol,
            afterNativeSol: directLeg.afterNativeSol,
            solSnapshotAtomic: directLeg.solSnapshotAtomic,
            tokenXMint,
            tokenYMint,
            withdrawnXAtomic,
            withdrawnYAtomic,
            withdrawnXMeasured: directLeg.withdrawnXMeasured,
            withdrawnYMeasured: directLeg.withdrawnYMeasured,
            decimalsX,
            decimalsY,
            priceX: prices[tokenXMint],
            priceY: prices[tokenYMint],
            solPriceUsd: prices[SOL_MINT],
            stablecoinMints: config.stablecoinMints ?? new Set<string>(),
            solRewardAtomic: directLeg.solRewardAtomic,
            sweptRewards,
          });
          const directLegAtomics = computeDirectLegAtomics({
            beforeNativeSol: directLeg.beforeNativeSol,
            afterNativeSol: directLeg.afterNativeSol,
            solSnapshotAtomic: directLeg.solSnapshotAtomic,
            tokenXMint,
            tokenYMint,
            withdrawnXAtomic,
            withdrawnYAtomic,
            withdrawnXMeasured: directLeg.withdrawnXMeasured,
            withdrawnYMeasured: directLeg.withdrawnYMeasured,
            decimalsX,
            decimalsY,
            priceX: prices[tokenXMint],
            priceY: prices[tokenYMint],
            solPriceUsd: prices[SOL_MINT],
            stablecoinMints: config.stablecoinMints ?? new Set<string>(),
            solRewardAtomic: directLeg.solRewardAtomic,
            sweptRewards,
            sweptRewardAtomics,
          });
          const nativeExtraUsd = nonSolNativeExitExtraUsd({
            tokenXMint,
            tokenYMint,
            beforeNativeSol: directLeg.beforeNativeSol,
            afterNativeSol: directLeg.afterNativeSol,
            solSnapshotAtomic: directLeg.solSnapshotAtomic,
            solPriceUsd: prices[SOL_MINT],
            solRewardAtomic: directLeg.solRewardAtomic,
          });
          const grossWithdrawnUsd =
            legs.withdrawnUsd === null || nativeExtraUsd === null
              ? null
              : legs.withdrawnUsd + nativeExtraUsd;
          return {
            grossWithdrawnUsd:
              grossWithdrawnUsd !== null &&
              Number.isFinite(grossWithdrawnUsd) &&
              grossWithdrawnUsd >= 0
                ? grossWithdrawnUsd
                : null,
            pendingFeeUsd: legs.pendingFeeUsd,
            sweptRewards,
            directLegProceedsUsd,
            directLegAtomics,
          };
        }).pipe(
          Effect.catch(() =>
            Effect.succeed({
              // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
              grossWithdrawnUsd: null as number | null,
              // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
              pendingFeeUsd: null as number | null,
              // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              sweptRewards: [] as ClaimedReward[],
              // SAFETY: The preceding branch establishes pricing failed closed, so the direct-leg total is null.
              directLegProceedsUsd: null as number | null,
              // SAFETY: The preceding branch establishes pricing failed closed, so no atomics are persisted.
              directLegAtomics: null as DirectLegAtomics | null,
            }),
          ),
        );
      }
      function platformFeeLegUsd(
        mintAddress: string,
        amountAtomic: number,
        decimals: number,
      ): Effect.Effect<{ readonly legUsd: number; readonly ataRentUsd: number } | null, never> {
        // oxlint-disable-next-line complexity -- price/rent availability guards.
        return Effect.gen(function* () {
          if (!Number.isFinite(amountAtomic) || amountAtomic <= 0) return null;
          if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
          const prices = yield* fetchTokenPrices([mintAddress, SOL_MINT], {
            useFallback: false,
          }).pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)));
          const tokenPrice = prices[mintAddress];
          const solPrice = prices[SOL_MINT];
          if (
            tokenPrice === undefined ||
            !Number.isFinite(tokenPrice) ||
            tokenPrice <= 0 ||
            solPrice === undefined ||
            !Number.isFinite(solPrice) ||
            solPrice <= 0
          ) {
            return null;
          }
          const legUsd = (amountAtomic / 10 ** decimals) * tokenPrice;
          const ataRentUsd = (ATA_RENT_EXEMPT_LAMPORTS / 1e9) * solPrice;
          if (!Number.isFinite(legUsd) || !Number.isFinite(ataRentUsd)) return null;
          return { legUsd, ataRentUsd };
        });
      }

      function buildPlatformTransferInstructions(
        tokenXMint: PublicKey,
        tokenYMint: PublicKey,
        revenueShare: RevenueShareResult,
        feeWallet: string,
        poolAddress: string,
        tokenXDecimals: number,
        tokenYDecimals: number,
      ) {
        // oxlint-disable-next-line complexity -- per-leg token program, ATA existence, and rent-threshold branches.
        return Effect.gen(function* () {
          // SAFETY: fresh empty instruction list owned by this builder invocation.
          const emptyInstructions = [] as TransactionInstruction[];
          const emptyResult = {
            transferInstructions: emptyInstructions,
            actualPlatformFeeX: 0,
            actualPlatformFeeY: 0,
            actualOperatorFeeX: 0,
            actualOperatorFeeY: 0,
          };
          const feeWalletPubkey = parsePublicKeyOrNull(feeWallet);
          if (feeWalletPubkey === null) {
            logger.warn("Invalid fee wallet address — skipping platform fee transfer", {
              pool: poolAddress,
            });
            return emptyResult;
          }
          const activeWallet = wallet;
          if (!activeWallet) return emptyResult;
          const legs: ReadonlyArray<{
            readonly mint: PublicKey;
            readonly amount: number;
            readonly decimals: number;
            readonly side: "x" | "y";
          }> = [
            {
              mint: tokenXMint,
              amount: revenueShare.amountToTransferX,
              decimals: tokenXDecimals,
              side: "x",
            },
            {
              mint: tokenYMint,
              amount: revenueShare.amountToTransferY,
              decimals: tokenYDecimals,
              side: "y",
            },
          ];
          const transferInstructions: TransactionInstruction[] = [];
          let transferredX = false;
          let transferredY = false;
          for (const leg of legs) {
            if (!(leg.amount >= 1)) continue;
            const mintAddress = leg.mint.toBase58();
            const mintInfo = yield* rpcCall((conn) => conn.getAccountInfo(leg.mint)).pipe(
              Effect.catch((err) => {
                logger.warn("Mint account lookup failed — skipping platform fee leg", {
                  pool: poolAddress,
                  mint: mintAddress,
                  error: underlyingErrorMessage(err),
                });
                return Effect.succeed(null);
              }),
            );
            if (mintInfo === null) {
              logger.warn("Mint account unavailable — skipping platform fee leg", {
                pool: poolAddress,
                mint: mintAddress,
              });
              continue;
            }
            let tokenProgramId: PublicKey;
            if (mintInfo.owner.equals(TOKEN_PROGRAM_ID)) {
              tokenProgramId = TOKEN_PROGRAM_ID;
            } else if (mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID)) {
              tokenProgramId = TOKEN_2022_PROGRAM_ID;
            } else {
              logger.warn("Unsupported token program owner for platform fee mint — skipping leg", {
                pool: poolAddress,
                mint: mintAddress,
                owner: mintInfo.owner.toBase58(),
              });
              continue;
            }
            // Derive BOTH ATAs with the mint's actual token program (Token-2022
            // mints have distinct ATAs from legacy SPL mints).
            const fromAta = getAssociatedTokenAddressSync(
              leg.mint,
              activeWallet.publicKey,
              false,
              tokenProgramId,
            );
            const toAta = getAssociatedTokenAddressSync(
              leg.mint,
              feeWalletPubkey,
              false,
              tokenProgramId,
            );
            const toAtaLookup = yield* Effect.result(rpcCall((conn) => conn.getAccountInfo(toAta)));
            if (toAtaLookup._tag === "Failure") {
              logger.warn("Destination ATA lookup failed — skipping platform fee leg", {
                pool: poolAddress,
                mint: mintAddress,
                error: underlyingErrorMessage(toAtaLookup.failure),
              });
              continue;
            }
            const toAtaInfo = toAtaLookup.success;
            if (!toAtaInfo) {
              // Never spend wallet rent (0.00203928 SOL) to create the fee
              // wallet's ATA when the platform fee leg cannot exceed that cost.
              const valuation = yield* platformFeeLegUsd(mintAddress, leg.amount, leg.decimals);
              if (valuation === null || !(valuation.legUsd > valuation.ataRentUsd)) {
                logger.info(
                  "Platform fee leg below ATA rent cost — not creating fee-wallet ATA (operator keeps share)",
                  {
                    pool: poolAddress,
                    mint: mintAddress,
                    side: leg.side,
                    feeUsd: valuation?.legUsd ?? null,
                    ataRentUsd: valuation?.ataRentUsd ?? null,
                  },
                );
                continue;
              }
              transferInstructions.push(
                createAssociatedTokenAccountInstruction(
                  activeWallet.publicKey,
                  toAta,
                  feeWalletPubkey,
                  leg.mint,
                  tokenProgramId,
                ),
              );
            }
            transferInstructions.push(
              createTransferInstruction(
                fromAta,
                toAta,
                activeWallet.publicKey,
                BigInt(Math.floor(leg.amount)),
                [],
                tokenProgramId,
              ),
            );
            if (leg.side === "x") transferredX = true;
            else transferredY = true;
          }
          if (transferInstructions.length > 0) {
            return {
              transferInstructions,
              actualPlatformFeeX: transferredX ? revenueShare.platformFeeX : 0,
              actualPlatformFeeY: transferredY ? revenueShare.platformFeeY : 0,
              actualOperatorFeeX: transferredX ? revenueShare.operatorFeeX : 0,
              actualOperatorFeeY: transferredY ? revenueShare.operatorFeeY : 0,
            };
          }
          logger.info("No platform fee to transfer — operator keeps full share", {
            pool: poolAddress,
          });
          return emptyResult;
        });
      }

      function settleRevenueShare(
        dlmm: MeteoraDlmmClient,
        revenueShare: RevenueShareResult,
        feeWallet: string,
        poolAddress: string,
      ) {
        return Effect.gen(function* () {
          if (revenueShare.platformFeeX <= 0 && revenueShare.platformFeeY <= 0) {
            return {
              transferInstructions: [],
              actualPlatformFeeX: 0,
              actualPlatformFeeY: 0,
              actualOperatorFeeX: 0,
              actualOperatorFeeY: 0,
            };
          }
          if (revenueShare.isCircular) {
            logger.info("Circular wallet detected — fees retained by operator", {
              pool: poolAddress,
              platformFeeX: revenueShare.platformFeeX,
              platformFeeY: revenueShare.platformFeeY,
            });
            return {
              transferInstructions: [],
              actualPlatformFeeX: revenueShare.platformFeeX,
              actualPlatformFeeY: revenueShare.platformFeeY,
              actualOperatorFeeX: revenueShare.platformFeeX,
              actualOperatorFeeY: revenueShare.platformFeeY,
            };
          }
          if (!feeWallet) {
            logger.warn("No fee wallet configured — skipping platform fee transfer", {
              pool: poolAddress,
            });
            return {
              transferInstructions: [],
              actualPlatformFeeX: 0,
              actualPlatformFeeY: 0,
              actualOperatorFeeX: 0,
              actualOperatorFeeY: 0,
            };
          }
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          const tokenXMint = dlmm.lbPair.tokenXMint as PublicKey;
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          const tokenYMint = dlmm.lbPair.tokenYMint as PublicKey;
          return yield* buildPlatformTransferInstructions(
            tokenXMint,
            tokenYMint,
            revenueShare,
            feeWallet,
            poolAddress,
            dlmm.tokenX.mint.decimals,
            dlmm.tokenY.mint.decimals,
          );
        });
      }

      function priceNetClaimUsd(
        dlmm: MeteoraDlmmClient,
        netFeeX: number,
        netFeeY: number,
      ): Effect.Effect<number | null, never> {
        // Mint-based USD of the NET claim, priced here where dlmm + mints +
        // decimals are in scope (mirrors simulateRebalance). Null when
        // either leg is unpriceable so callers fail the compound gate closed
        // instead of booking a symbol-based mis-estimate. Pricing is
        // best-effort and must not fail an already-confirmed claim.
        return Effect.gen(function* () {
          const tokenXMint = dlmm.lbPair.tokenXMint.toBase58();
          const tokenYMint = dlmm.lbPair.tokenYMint.toBase58();
          // useFallback: false — netFeesUsd books into cumulativeFeesClaimedUsd
          // (the compound gate input), so it carries the same ledger-booking
          // responsibility as the exit path: a static-fallback fabrication
          // here would compound on phantom value. Unresolvable → null → caller
          // `?? 0` → the compound gate fails closed instead of booking fiction.
          const prices = yield* fetchTokenPrices([tokenXMint, tokenYMint], {
            useFallback: false,
          }).pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)));
          const priceX = prices[tokenXMint];
          const priceY = prices[tokenYMint];
          if (
            priceX == null ||
            !Number.isFinite(priceX) ||
            priceX <= 0 ||
            priceY == null ||
            !Number.isFinite(priceY) ||
            priceY <= 0
          ) {
            return null;
          }
          const netFeesUsd =
            (netFeeX / 10 ** dlmm.tokenX.mint.decimals) * priceX +
            (netFeeY / 10 ** dlmm.tokenY.mint.decimals) * priceY;
          return finiteUsdOrNull(netFeesUsd);
        }).pipe(
          // SAFETY: Pricing is best-effort after a confirmed claim — any pricing failure resolves to null (never 0, never the mark) so callers book NULL realized PnL.
          Effect.catch(() => Effect.succeed(null as number | null)),
        );
      }
      /** Convert every positive claimed-fee leg, isolating per-leg failures. */
      function convertFeeLegs(
        poolAddress: string,
        inputMints: ReadonlyArray<string>,
        amounts: ReadonlyArray<number>,
        targetMint: string,
        inputUsdByMint: ReadonlyMap<string, number>,
      ): Effect.Effect<
        {
          readonly signatures: string[];
          readonly outputAtomic: bigint | null;
          readonly legResults: FeeConversionLegResult[];
        },
        never
      > {
        return Effect.gen(function* () {
          const legResults: FeeConversionLegResult[] = [];
          for (let index = 0; index < inputMints.length; index += 1) {
            const mint = inputMints[index];
            const amount = amounts[index];
            if (mint === undefined || amount === undefined || amount <= 0) continue;
            const leg = yield* convertFeeLegOutcome(poolAddress, mint, amount, targetMint);
            legResults.push({ ...leg, inputUsd: inputUsdByMint.get(mint) ?? null });
          }
          // The aggregate is UNKNOWN when any converted leg's receipt is
          // unmeasured (see `aggregateConvertedOutput`): a partial subtotal must
          // never be priced as the complete proceeds.
          const aggregate = aggregateConvertedOutput(legResults);
          return {
            signatures: [...aggregate.signatures],
            outputAtomic: aggregate.outputAtomic,
            legResults,
          };
        });
      }

      /**
       * Pre-swap USD value of each claimed-fee leg, for the conversion-shortfall
       * debit. Inputs are the NET claim amounts (what the conversion legs
       * receive, and what `netFeesUsd` booked). Fail-open: an unpriceable leg
       * maps to no entry, so the engine leaves the shortfall unbooked instead of
       * treating it as zero-value.
       */
      function priceClaimInputLegsUsd(
        meta: PoolImmutableMeta,
        netFeeXAtomic: number,
        netFeeYAtomic: number,
      ): Effect.Effect<ReadonlyMap<string, number>, never> {
        return Effect.gen(function* () {
          // Conversion accounting is REAL money: a static fallback mark ($1 for
          // a stablecoin whose measured price is unavailable) would book a
          // fabricated debit against cumulative fees. Unpriced legs stay absent
          // so the engine leaves the shortfall unbooked.
          const prices = yield* fetchTokenPrices([meta.tokenXMint, meta.tokenYMint], {
            useFallback: false,
          }).pipe(Effect.catch(() => Effect.succeed<Record<string, number>>({})));
          const priced = new Map<string, number>();
          const legs: ReadonlyArray<readonly [string, number, number]> = [
            [meta.tokenXMint, netFeeXAtomic, meta.tokenXDecimals],
            [meta.tokenYMint, netFeeYAtomic, meta.tokenYDecimals],
          ];
          for (const [mint, amountAtomic, decimals] of legs) {
            const price = prices[mint];
            if (price === undefined || !Number.isFinite(price) || price <= 0) continue;
            const usd = finiteUsdOrNull((amountAtomic / 10 ** decimals) * price);
            if (usd !== null) priced.set(mint, usd);
          }
          return priced;
        });
      }

      function convertOneFeeLeg(
        inputMint: string | undefined,
        amount: number | undefined,
        targetMint: string,
      ) {
        return Effect.gen(function* () {
          if (!inputMint || amount === undefined || amount <= 0) return null;
          if (inputMint === targetMint) {
            // Passthrough: the claimed tokens are already the destination mint.
            // Nothing swapped, so the amount is reported but excluded from the
            // swap-output total and the conversion-shortfall identity (pricing
            // them at two different marks would fabricate a debit).
            return {
              outputAtomic: BigInt(Math.trunc(amount)),
              signature: null,
              passthrough: true,
            };
          }
          const quote = yield* quoteSwapToken(inputMint, targetMint, BigInt(Math.trunc(amount)));
          yield* requireFeeConversionOutput(quote);
          const signature = yield* swapToken(
            inputMint,
            targetMint,
            BigInt(Math.trunc(amount)),
            quote,
          );
          // Record what the CONFIRMED swap actually delivered, not the quote:
          // up to the slippage cap arrives short of `outAmount`. An unreadable
          // delta keeps the signature and leaves the leg's USD unbooked.
          const outputAtomic = yield* getConfirmedSwapTokenOutput(signature, targetMint);
          return { outputAtomic, signature, passthrough: false };
        });
      }

      /**
       * Convert ONE claimed-fee leg into the destination mint, returning a
       * structural leg result. Never fails: a leg swap failure is captured with
       * its message so the caller can convert the remaining leg and the engine
       * can warn + audit the partial harvest.
       */
      function convertFeeLegOutcome(
        poolAddress: string,
        mint: string,
        amount: number,
        targetMint: string,
      ): Effect.Effect<FeeConversionLegResult, never> {
        const amountAtomic = String(Math.trunc(amount));
        return Effect.gen(function* () {
          const converted = yield* convertOneFeeLeg(mint, amount, targetMint).pipe(
            Effect.catch((err) =>
              Effect.succeed({
                failed: err instanceof Error ? err.message : String(err),
                unresolved: err instanceof TxUnresolvedError ? err.signature : null,
              }),
            ),
          );
          if (converted === null) return feeLegSkipped(mint, amountAtomic);
          if ("failed" in converted) {
            // An unresolved submission may still land: record it as such (with
            // its signature) instead of a known non-conversion.
            if (converted.unresolved !== null) {
              logger.warn("[fee-harvest] claimed-fee leg conversion unresolved", {
                pool: poolAddress,
                mint,
                amount,
                targetMint,
                signature: converted.unresolved,
                error: converted.failed,
              });
              return feeLegUnresolved(mint, amountAtomic, converted.unresolved, converted.failed);
            }
            logger.warn("[fee-harvest] claimed-fee leg conversion failed", {
              pool: poolAddress,
              mint,
              amount,
              targetMint,
              error: converted.failed,
            });
            return feeLegFailed(mint, amountAtomic, converted.failed);
          }
          return {
            mint,
            amountAtomic,
            status: "converted",
            outputAtomic:
              converted.outputAtomic === null ? null : converted.outputAtomic.toString(),
            signature: converted.signature,
            error: null,
            ...(converted.passthrough ? { passthrough: true } : undefined),
          };
        });
      }

      function priceConvertedOutput(targetMint: string, outputAtomic: bigint) {
        return Effect.gen(function* () {
          // Same rule as the claim-input pricing: never a static fallback mark
          // for conversion accounting (see priceClaimInputLegsUsd).
          const prices = yield* fetchTokenPrices([targetMint], { useFallback: false });
          const decimals = yield* getTokenMeta(targetMint).pipe(
            Effect.map((meta) => meta.decimals),
          );
          const price = prices[targetMint];
          if (price === undefined || !Number.isFinite(price) || price <= 0) return null;
          return finiteUsdOrNull((Number(outputAtomic) / 10 ** decimals) * price);
        });
      }
      function broadcastRewardClaimTxs(claimTxs: ReadonlyArray<Transaction>) {
        return Effect.gen(function* () {
          const txSignatures: string[] = [];
          for (const tx of claimTxs) {
            const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
              conn.getLatestBlockhash(),
            );
            tx.feePayer = wallet!.publicKey;
            tx.recentBlockhash = blockhash;
            applyLegacyTransactionGuards(tx, false, false);
            tx.sign(wallet!);
            const signature = yield* sendRawTransaction(tx.serialize(), {
              skipPreflight: false,
              preflightCommitment: "confirmed",
            });
            yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
            txSignatures.push(signature);
          }
          return txSignatures;
        });
      }

      function fetchRewardPrices(
        pricedMints: ReadonlyArray<string>,
      ): Effect.Effect<TokenPriceMap, never> {
        return Effect.gen(function* () {
          if (pricedMints.length === 0) return EMPTY_TOKEN_PRICES;
          return yield* fetchTokenPrices(pricedMints).pipe(
            Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)),
          );
        });
      }

      function priceRewardClaimSlot(
        slot: RewardClaimSlot,
        prices: TokenPriceMap,
        poolAddress: string,
      ) {
        return Effect.gen(function* () {
          const mint = rewardMintOrUnknown(slot.mint);
          const price = mint === "unknown" ? undefined : prices[mint];
          if (price === undefined || !Number.isFinite(price) || price <= 0) {
            if (mint !== "unknown") {
              logger.warn("Reward mint price unavailable — recording raw amount only", {
                pool: poolAddress,
                mint,
              });
            }
            return { mint, amountAtomic: slot.amountAtomic, amountUsd: null };
          }
          const decimals = yield* getTokenMeta(mint).pipe(
            Effect.map((m) => m.decimals),
            Effect.catch(() => Effect.succeed(null)),
          );
          if (decimals === null) {
            logger.warn("Reward mint decimals unavailable — recording raw amount only", {
              pool: poolAddress,
              mint,
            });
            return { mint, amountAtomic: slot.amountAtomic, amountUsd: null };
          }
          const amountUsd = (slot.amountAtomic / Math.pow(10, decimals)) * price;
          return {
            mint,
            amountAtomic: slot.amountAtomic,
            amountUsd: finiteUsdOrNull(amountUsd),
          };
        });
      }

      function priceRewardClaimSlots(
        slots: ReadonlyArray<RewardClaimSlot>,
        prices: TokenPriceMap,
        poolAddress: string,
      ) {
        return Effect.gen(function* () {
          const rewards: ClaimedReward[] = [];
          for (const slot of slots) {
            rewards.push(yield* priceRewardClaimSlot(slot, prices, poolAddress));
          }
          return rewards;
        });
      }

      function readAtaReclaimWalletAccounts(
        walletPubkey: PublicKey,
      ): Effect.Effect<ReadonlyArray<WalletTokenAccountForReclaim>, Error> {
        return Effect.gen(function* () {
          const byAddress = new Map<string, WalletTokenAccountForReclaim>();
          for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
            const response = yield* rpcCall((conn) =>
              conn.getTokenAccountsByOwner(
                walletPubkey,
                { programId },
                TOKEN_ACCOUNT_BASE64_CONFIG,
              ),
            );
            for (const entry of response.value) {
              if (!entry.account.owner.equals(programId)) continue;
              const decoded = decodeReclaimTokenAccount({
                pubkey: entry.pubkey,
                account: entry.account,
                expectedProgramId: programId,
              });
              if (decoded !== null) byAddress.set(decoded.address, decoded);
            }
          }
          return [...byAddress.values()];
        });
      }

      function poolMintsForAtaReclaim(
        poolAddress: string,
      ): Effect.Effect<readonly [string, string], Error> {
        return Effect.gen(function* () {
          const meta = yield* getPoolImmutableMeta(poolAddress);
          return [meta.tokenXMint, meta.tokenYMint] as const;
        });
      }

      function collectAtaReclaimExclusions(walletAddress: string): Effect.Effect<
        {
          readonly stablecoinMints: ReadonlySet<string>;
          readonly openPositionMints: ReadonlySet<string>;
          readonly settlementMints: ReadonlySet<string>;
          readonly activeEntryMints: ReadonlySet<string>;
        },
        Error
      > {
        // oxlint-disable-next-line complexity -- ordered DB + fresh-chain exclusion gathering.
        return Effect.gen(function* () {
          const agentInstanceId = config.agentInstanceId ?? "primary";
          const openPositionMints = new Set<string>();
          const poolsNeedingMintLookup = new Set<string>();
          const openPositions = yield* db.getAllPositions();
          for (const pos of openPositions) {
            if (pos.tokenXMint) openPositionMints.add(pos.tokenXMint);
            if (pos.tokenYMint) openPositionMints.add(pos.tokenYMint);
            if (!pos.tokenXMint || !pos.tokenYMint) poolsNeedingMintLookup.add(pos.poolAddress);
          }
          const pendingCloseIds = yield* db.getPendingCloseVerificationPositions();
          for (const positionId of pendingCloseIds) {
            const pos = yield* db.getPosition(positionId);
            if (pos === null) continue;
            if (pos.tokenXMint) openPositionMints.add(pos.tokenXMint);
            if (pos.tokenYMint) openPositionMints.add(pos.tokenYMint);
            if (!pos.tokenXMint || !pos.tokenYMint) poolsNeedingMintLookup.add(pos.poolAddress);
          }
          // Fresh on-chain positions: read the whole wallet position set so a
          // position opened outside Prism protects its pool-leg ATAs too.
          const chainPositions = yield* fetchPositionSlices(walletAddress);
          for (const row of chainPositions.rows) {
            poolsNeedingMintLookup.add(row.poolAddress);
          }
          for (const poolAddress of poolsNeedingMintLookup) {
            const [tokenX, tokenY] = yield* poolMintsForAtaReclaim(poolAddress);
            openPositionMints.add(tokenX);
            openPositionMints.add(tokenY);
          }
          const settlementMints = new Set<string>();
          const now = Date.now();
          const settlementJobs = yield* db.listSettlementJobs(walletAddress, agentInstanceId);
          for (const job of settlementJobs) {
            const nonTerminal = job.status !== "confirmed" && job.status !== "terminal";
            const recentlyBroadcast =
              job.txSignature !== null &&
              now - job.updatedAt <= ATA_RECLAIM_SETTLEMENT_LANDING_GRACE_MS;
            if (nonTerminal || recentlyBroadcast) settlementMints.add(job.tokenMint);
          }
          const activeEntryMints = new Set<string>();
          const operations = yield* db.listExecutionOperations(walletAddress, agentInstanceId);
          for (const operation of operations) {
            if (operation.operationType !== "entry") continue;
            const active =
              operation.status === "planned" ||
              operation.status === "prepared" ||
              operation.status === "submitted" ||
              operation.status === "retryable";
            if (active) activeEntryMints.add(operation.tokenMint);
          }
          return {
            stablecoinMints: config.stablecoinMints ?? new Set<string>(),
            openPositionMints,
            settlementMints,
            activeEntryMints,
          };
        });
      }

      function emptyAtaReclaimResult(
        options: AtaRentReclaimOptions | undefined,
        skipped: boolean,
        reason: string | null,
      ): AtaRentReclaimResult {
        return {
          skipped,
          reason,
          dryRun: options?.dryRun === true,
          includeWsol: options?.includeWsol === true,
          candidateCount: 0,
          reclaimedAccounts: [],
          skippedAccounts: [],
          batchCount: 0,
          txSignatures: [],
          reclaimedLamports: 0,
        };
      }

      function reclaimAtaRentImpl(
        options?: AtaRentReclaimOptions,
      ): Effect.Effect<AtaRentReclaimResult, Error> {
        // oxlint-disable-next-line complexity -- enumeration, exclusions, re-check, batching and send branches.
        return Effect.gen(function* () {
          const dryRun = options?.dryRun === true;
          const includeWsol = options?.includeWsol === true;
          if (config.paperTrading === true) {
            return emptyAtaReclaimResult(options, true, "paper-trading");
          }
          const activeWallet = wallet;
          if (!activeWallet) {
            return emptyAtaReclaimResult(options, true, "no-wallet");
          }
          const walletAddress = activeWallet.publicKey.toBase58();
          const walletAccounts = yield* readAtaReclaimWalletAccounts(activeWallet.publicKey);
          const exclusions = yield* collectAtaReclaimExclusions(walletAddress);
          const selection = selectReclaimableAtas(walletAccounts, {
            walletAddress,
            stablecoinMints: exclusions.stablecoinMints,
            openPositionMints: exclusions.openPositionMints,
            settlementMints: exclusions.settlementMints,
            activeEntryMints: exclusions.activeEntryMints,
            includeWsol,
          });
          const batchSize = normalizeAtaReclaimBatchSize(options?.batchSize);
          const initialPlans = buildCloseAccountBatches({
            wallet: activeWallet.publicKey,
            accounts: selection.eligible,
            batchSize,
          });
          if (dryRun) {
            return {
              skipped: false,
              reason: null,
              dryRun: true,
              includeWsol,
              candidateCount: selection.eligible.length,
              reclaimedAccounts: selection.eligible.map((account) => ({
                address: account.address,
                mint: account.mint,
                programId: account.programId,
                lamports: account.lamports,
              })),
              skippedAccounts: selection.skipped,
              batchCount: initialPlans.length,
              txSignatures: [],
              reclaimedLamports: totalLamports(selection.eligible),
            };
          }
          const reclaimed: ReclaimableAta[] = [];
          const txSignatures: string[] = [];
          const skippedAfterRecheck: Array<{
            readonly address: string;
            readonly mint: string;
            readonly programId: "token" | "token-2022";
            readonly reason: string;
          }> = [];
          for (const plan of initialPlans) {
            const pubkeys = plan.accounts.map((account) => new PublicKey(account.address));
            const infos = yield* rpcCall((conn) => conn.getMultipleAccountsInfo(pubkeys));
            const freshAccounts: ReclaimableAta[] = [];
            for (let index = 0; index < plan.accounts.length; index += 1) {
              const account = plan.accounts[index]!;
              const info = infos[index] ?? null;
              if (info === null) {
                skippedAfterRecheck.push({
                  address: account.address,
                  mint: account.mint,
                  programId: account.programId,
                  reason: "account-closed-before-send",
                });
                continue;
              }
              const expectedProgramId =
                account.programId === "token-2022" ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
              const decoded = decodeReclaimTokenAccount({
                pubkey: pubkeys[index]!,
                account: info,
                expectedProgramId,
              });
              if (
                decoded === null ||
                decoded.address !== account.address ||
                decoded.mint !== account.mint ||
                decoded.state !== "initialized" ||
                decoded.owner !== walletAddress
              ) {
                skippedAfterRecheck.push({
                  address: account.address,
                  mint: account.mint,
                  programId: account.programId,
                  reason: "account-state-changed-before-send",
                });
                continue;
              }
              const isWsolUnwrap = decoded.mint === SOL_MINT && includeWsol;
              if (!isWsolUnwrap && decoded.amountAtomic !== 0n) {
                skippedAfterRecheck.push({
                  address: account.address,
                  mint: account.mint,
                  programId: account.programId,
                  reason: "non-zero-balance-before-send",
                });
                continue;
              }
              freshAccounts.push({
                address: decoded.address,
                mint: decoded.mint,
                programId: decoded.programId,
                lamports: info.lamports,
                amountAtomic: decoded.amountAtomic,
              });
            }
            if (freshAccounts.length === 0) continue;
            const freshPlans = buildCloseAccountBatches({
              wallet: activeWallet.publicKey,
              accounts: freshAccounts,
              batchSize: freshAccounts.length,
            });
            const freshPlan = freshPlans[0];
            if (!freshPlan) continue;
            const sendResult = yield* Effect.gen(function* () {
              const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
                conn.getLatestBlockhash(),
              );
              const tx = new Transaction({
                feePayer: activeWallet.publicKey,
                recentBlockhash: blockhash,
              });
              tx.add(...freshPlan.instructions);
              applyLegacyTransactionGuards(tx, false, false);
              const wireSize = legacyTransactionWireSizeOrNull(tx);
              if (wireSize === null || wireSize > PACKET_DATA_SIZE) {
                const sizeText = wireSize === null ? `>${PACKET_DATA_SIZE}` : String(wireSize);
                const message = `[tx-size] ATA rent reclaim transaction is ${sizeText} bytes > ${PACKET_DATA_SIZE}-byte Solana limit — refusing to broadcast`;
                logger.error(message, { wireSize, limit: PACKET_DATA_SIZE });
                return yield* Effect.fail(new AdapterError({ message }));
              }
              tx.sign(activeWallet);
              const signature = yield* sendRawTransaction(tx.serialize(), {
                skipPreflight: false,
                preflightCommitment: "confirmed",
              });
              yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
              return { signature, accounts: freshAccounts, wireSize };
            }).pipe(Effect.result);
            if (sendResult._tag === "Failure") {
              logger.warn("ATA rent reclaim batch failed", {
                error: underlyingErrorMessage(sendResult.failure),
                accounts: freshAccounts.map((account) => account.address),
              });
              for (const account of freshAccounts) {
                skippedAfterRecheck.push({
                  address: account.address,
                  mint: account.mint,
                  programId: account.programId,
                  reason: "close-failed",
                });
              }
              continue;
            }
            txSignatures.push(sendResult.success.signature);
            reclaimed.push(...freshAccounts);
            logger.info("rent_reclaim", {
              event: "rent_reclaim",
              wallet: walletAddress,
              signature: sendResult.success.signature,
              accounts: freshAccounts.map((account) => ({
                address: account.address,
                mint: account.mint,
                programId: account.programId,
                lamports: account.lamports,
                amountAtomic: account.amountAtomic.toString(),
              })),
              count: freshAccounts.length,
              lamportsReclaimed: totalLamports(freshAccounts),
            });
            yield* invalidateBalanceCaches;
          }
          return {
            skipped: false,
            reason: null,
            dryRun: false,
            includeWsol,
            candidateCount: selection.eligible.length,
            reclaimedAccounts: reclaimed.map((account) => ({
              address: account.address,
              mint: account.mint,
              programId: account.programId,
              lamports: account.lamports,
            })),
            skippedAccounts: [...selection.skipped, ...skippedAfterRecheck],
            batchCount: txSignatures.length,
            txSignatures,
            reclaimedLamports: totalLamports(reclaimed),
          };
        });
      }

      // ─── API implementation ────────────────────────────────────────────────

      let recurringDiscoveryPageCount = 1;

      const api: AdapterApi = {
        hasWallet: () => wallet !== null,

        getWalletAddress: () => wallet?.publicKey.toBase58() ?? null,

        getWalletBalanceUsd: () => cachedWalletBalance,

        getWalletValuation: () => cachedWalletValuation,

        getWalletHoldings: () => cachedWalletHoldings,

        getNativeSolBalance: () =>
          Effect.gen(function* () {
            if (!wallet) return 0n;
            return yield* readNativeSolBalance();
          }),

        getTokenBalance: (mintAddress: string) => readTokenBalance(mintAddress),

        getTokenPrices: (mints: ReadonlyArray<string>, opts?: { readonly useFallback?: boolean }) =>
          fetchTokenPrices(mints, opts),

        getTokenPriceEvidence: (mints: ReadonlyArray<string>) =>
          fetchTokenPrices(mints, { useFallback: false }).pipe(
            Effect.map((prices) => {
              return [...new Set(mints)].flatMap((mint) => {
                const priceUsd = prices[mint];
                const observedAt =
                  tokenMetaCache.get(mint)?.meta.priceFetchedAt ??
                  priceCache.get(mint)?.fetchedAt ??
                  Date.now();
                return priceUsd !== undefined && Number.isFinite(priceUsd) && priceUsd > 0
                  ? [{ mint, priceUsd, observedAt, fallbackUsed: false as const }]
                  : [];
              });
            }),
          ),

        getTokenDecimals: (mintAddress: string) =>
          getTokenMeta(mintAddress).pipe(Effect.map((m) => m.decimals)),

        hydrateTokenMetadata: (entries) =>
          Effect.gen(function* () {
            for (const entry of entries) {
              const symbol = entry.symbol.trim();
              if (
                entry.mint.length === 0 ||
                symbol.length === 0 ||
                !Number.isInteger(entry.decimals) ||
                entry.decimals < 0 ||
                entry.decimals > 255
              ) {
                continue;
              }
              const existing = tokenMetaCache.get(entry.mint);
              // A real cached symbol is already authoritative; never downgrade
              // it with another row. Prefix/absent entries upgrade in place,
              // preserving any cached price fields.
              if (existing !== undefined && !isMintPrefixSymbol(existing.meta.symbol, entry.mint)) {
                continue;
              }
              const meta: TokenMeta = existing
                ? { ...existing.meta, symbol, decimals: entry.decimals }
                : { symbol, decimals: entry.decimals };
              yield* persistTokenMeta(entry.mint, meta);
            }
          }),

        getMintAuthorities: (mintAddress: string) => getMintAuthorities(mintAddress),

        reclaimAtaRent: (options) =>
          reclaimAtaRentImpl(options).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `Failed to reclaim ATA rent: ${String(err)}`,
                  cause: err,
                }),
              ),
            ),
          ),

        // Wash forensics: one Helius enhanced-API call on the pool's recent
        // transactions. DLMM swaps are not in Helius's parsed models, but the
        // feePayer per tx survives — the wallet-concentration/burst-density
        // signals only need who paid + when. Fail-open: any fetch/parse error,
        // a non-Helius RPC host, or the switch being off returns null.
        getPoolWashEvidence: (poolAddress) =>
          Effect.gen(function* () {
            if (config.launchWashForensicsEnabled !== true) return null;
            if (!config.heliusApiKey) return null;
            const cachedWash = washEvidenceCache.get(poolAddress);
            if (cachedWash !== undefined) {
              if (Date.now() - cachedWash.fetchedAt < WASH_EVIDENCE_CACHE_TTL_MS) {
                return cachedWash.evidence;
              }
              // Evict expired on read (bounded by radar pools per TTL window).
              washEvidenceCache.delete(poolAddress);
            }
            const enhancedHost = resolveHeliusEnhancedHost(config.solanaRpcUrl);
            if (enhancedHost === null) return null;
            const url =
              `https://${enhancedHost}/v0/addresses/${poolAddress}/transactions` +
              `?limit=40&api-key=${encodeURIComponent(config.heliusApiKey)}`;
            const parsed: JsonValue = yield* Effect.tryPromise({
              try: async () => {
                const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
                if (!res.ok) throw new Error(`heluis wash fetch ${res.status}`);
                // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                return (await res.json()) as JsonValue;
              },
              catch: () => null,
            }).pipe(Effect.catch(() => Effect.succeed(null)));
            if (!Array.isArray(parsed) || parsed.length === 0) return null;
            const rows = collectWashRows(parsed);
            if (rows.length === 0) return null;
            const evidence = scoreWashEvidence(rows);
            setWashEvidence(poolAddress, evidence);
            return evidence;
          }).pipe(Effect.catch(() => Effect.succeed(null))),

        prefetchActiveSlices: (poolAddresses) => prefetchActiveSlices(poolAddresses),

        prefetchDlmms: (poolAddresses) => prefetchDlmms(poolAddresses),

        getPoolState: (poolAddress, opts) =>
          Effect.gen(function* () {
            const dlmm = yield* getDlmm(poolAddress);
            const lbPair = dlmm.lbPair;
            // Did this call HIT the memo? Only a FRESH fetch may re-stamp the
            // TTL after assembly — re-stamping on hits would make freshness
            // caller-cadence-dependent (a frequent caller keeps the memo alive
            // forever) and could refresh a screener-populated entry whose bins
            // are older than the TTL.
            const memoHit = (() => {
              const m = activeBinMemo.get(poolAddress);
              return (
                m !== undefined &&
                m.price !== "" &&
                Date.now() - m.fetchedAt < ACTIVE_BIN_MEMO_TTL_MS
              );
            })();
            const activeBin = yield* memoizedActiveBin(poolAddress, dlmm);

            // skipStats (datapi-hit path): tvl/volume/fees are overwritten by the
            // overlay — skip the 2 reserve reads + price chain entirely.
            const stats =
              opts?.skipStats === true
                ? { tvlUsd: 0, volume24hUsd: 0, fees24hUsd: 0, apr: 0 }
                : yield* fetchPoolStats(poolAddress);
            const [tokenXMeta, tokenYMeta] = yield* Effect.all([
              getTokenMeta(lbPair.tokenXMint.toBase58()),
              getTokenMeta(lbPair.tokenYMint.toBase58()),
            ]);

            // The TTL clock starts when the pool-state ASSEMBLY completes, not
            // when the active bin was fetched: for a cold or rotating pool the
            // metadata/reserves/pricing resolution can exceed 3s, and the
            // immediately following getBinArray call must still hit the memo
            // (otherwise the dedup is defeated exactly in the high-latency,
            // high-cardinality scenario it exists for).
            if (!memoHit) {
              const assembledMemo = activeBinMemo.get(poolAddress);
              if (assembledMemo) {
                // The active bin was fetched THIS call: extend the TTL across
                // the assembly window so the immediately following getBinArray
                // still hits the memo (the data is at most the assembly
                // duration old). Hits are untouched.
                activeBinMemo.set(poolAddress, { ...assembledMemo, fetchedAt: Date.now() });
                trimOldestCacheEntries(activeBinMemo, 2000);
              }
            }

            return {
              address: poolAddress,
              tokenX: lbPair.tokenXMint.toBase58(),
              tokenY: lbPair.tokenYMint.toBase58(),
              tokenXSymbol: tokenXMeta.symbol,
              tokenYSymbol: tokenYMeta.symbol,
              tvlUsd: stats.tvlUsd,
              volume24hUsd: stats.volume24hUsd,
              fees24hUsd: stats.fees24hUsd,
              apr: stats.apr,
              activeBinId: activeBin.binId,
              binStep: lbPair.binStep,
              // Real human price (tokenY per tokenX), not the raw geometric
              // pricePerLamport. The SDK's BinLiquidity.pricePerToken already
              // folds in the token-decimal scale (pricePerLamport ×
              // 10^(decX - decY)); the raw price is scale-free and useless as a
              // USD-like price (it made SOL/USDC report ~0.0758 instead of ~$76).
              currentPrice: Number(activeBin.pricePerToken || activeBin.price),
              timestamp: Date.now(),
              poolKind: "dlmm" as const,
              spacingBps: lbPair.binStep,
              baseFeeRate: resolveDlmmBaseFeeRate(dlmm),
              // tvl comes from on-chain reserves × price, but volume/fees are
              // modeled — see fetchPoolStats. The Meteora Data API overlay in
              // program.ts upgrades this to "datapi" when available.
              statsSource: "heuristic" as const,
            };
          }).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `Failed to get pool state: ${String(err)}`,
                  poolAddress,
                  cause: err,
                }),
              ),
            ),
          ),

        /**
         * Legacy raw-price → real-price scale factor for a pool, from the token
         * decimals already unpacked by DLMM.create: 10^(decX - decY), the exact
         * per-pool constant pricePerToken / price equals. Used only by the
         * one-time price-scale backfill. Reads NO extra RPC (getActiveBin is
         * deliberately avoided — it is the slow/timeout-prone call and the factor
         * depends only on decimals, which DLMM.create already fetched).
         */
        getPriceScale: (poolAddress) =>
          Effect.gen(function* () {
            const meta = yield* getPoolImmutableMeta(poolAddress);
            const decX = meta.tokenXDecimals;
            const decY = meta.tokenYDecimals;
            if (!Number.isFinite(decX) || !Number.isFinite(decY)) {
              return 1;
            }
            const factor = 10 ** (decX - decY);
            if (!Number.isFinite(factor) || factor <= 0) {
              return 1;
            }
            return factor;
          }),

        getBinArray: (poolAddress) =>
          Effect.gen(function* () {
            const dlmm = yield* getDlmm(poolAddress);
            const halfRange = 20;
            const binStep = Number(dlmm.lbPair.binStep);

            // Real per-bin reserves from the on-chain bin arrays. The SDK fills
            // uninitialized bins with zero-amount placeholders, which is the
            // truthful "empty bin" representation. BR15: served from the
            // scan-interval bins-around memo (separate from the short
            // active-bin memo), so the ±20-bin window is shared across scan
            // cycles while getPoolState still refreshes active bin/price.
            //
            // Bins-around FIRST (RPC dedup): its verified snapshot carries the
            // active bin id and the active slot's price, and the bounds/active
            // below are derived from that snapshot anyway — a preceding
            // memoizedActiveBin fetch (active slice + slot + re-read) was
            // pure duplication on the success path, worst exactly when the
            // memo had expired between getPoolState and here (cold path paid
            // both fetches = 6-7 sliced reads). On a memo hit no RPC runs; on
            // a miss the active-bin fetch runs only where its value is consumed:
            // the failure report below and the missing-snapshot-price fallback.
            const realBins = yield* memoizedBinsAround(poolAddress, dlmm, halfRange).pipe(
              Effect.catch((err) => {
                logger.warn(
                  "Real bin reserves unavailable — bin-derived metrics will be marked unknown",
                  { pool: poolAddress, error: String(err) },
                );
                return Effect.succeed(null);
              }),
            );

            if (realBins === null) {
              const activeBin = yield* memoizedActiveBin(poolAddress, dlmm);
              // Explicit unknown state: metrics skip the auth/utilization gates
              // with a warning instead of consuming fabricated 1.0 values. The
              // local memo value is the best available fallback.
              return {
                lowerBinId: activeBin.binId - halfRange,
                upperBinId: activeBin.binId + halfRange,
                bins: [],
                activeBinId: activeBin.binId,
                binStep,
                reservesKnown: false,
              };
            }

            // Derive the bounds + active bin FROM THE FETCHED SNAPSHOT, not the
            // local memo value: the pool can move between getPoolState and the
            // bins fetch, and realBins.activeBin is that fetch's own snapshot.
            // Filtering newer bins with an older ±20 range would distort the
            // bin-utilization/concentration inputs while reporting
            // reservesKnown: true.
            const snapshotActiveBinId = realBins.activeBin;
            const snapshotLower = snapshotActiveBinId - halfRange;
            const snapshotUpper = snapshotActiveBinId + halfRange;
            const snapshotActivePrice = realBins.bins.find(
              (b) => b.binId === snapshotActiveBinId,
            )?.price;
            // Missing snapshot price (active bin absent from the window —
            // not expected for ±20): fall back to the memoized active bin,
            // which the bins fetch just populated from this same snapshot,
            // so this is a memo hit, not another RPC.
            const basePrice =
              snapshotActivePrice !== undefined
                ? Number(snapshotActivePrice)
                : Number((yield* memoizedActiveBin(poolAddress, dlmm)).price);
            const bins: BinData[] = realBins.bins
              .filter((b) => b.binId >= snapshotLower && b.binId <= snapshotUpper)
              .map((b) => {
                const parsedPrice = Number(b.price);
                return {
                  binId: b.binId,
                  price:
                    Number.isFinite(parsedPrice) && parsedPrice > 0
                      ? parsedPrice
                      : basePrice * Math.pow(1 + binStep / 10000, b.binId - snapshotActiveBinId),
                  reserveX: BigInt(b.xAmount.toString()),
                  reserveY: BigInt(b.yAmount.toString()),
                  liquiditySupply: BigInt(b.supply.toString()),
                };
              });

            return {
              lowerBinId: snapshotLower,
              upperBinId: snapshotUpper,
              bins,
              activeBinId: snapshotActiveBinId,
              binStep,
              reservesKnown: true,
            };
          }),

        // BR3: header/tail-sliced discovery (position-layout.ts) instead of
        // the SDK crawl (~65 KB/held-pool: full position accounts + covering
        // bin arrays). The sole consumer (reconcileExternalCloses) needs
        // existence + range only; value-ish fields the slice cannot carry
        // (liquidityShares/fees/openedAt) report 0 — they were already
        // placeholders (depositedUsd/currentValueUsd were 0) and no other
        // caller reads them (grep-verified). Reconcile needs only identity,
        // so this path deliberately avoids the tail RPC entirely.
        // BR25a: one wallet-wide position-head fetch per scan cycle (reconcile).
        getWalletPositionHeads: (walletAddress) =>
          Effect.gen(function* () {
            const { rows } = yield* fetchPositionHeads(walletAddress);
            return rows.map((row) => ({
              poolAddress: row.poolAddress,
              positionPubKey: row.pubkey.toBase58(),
            }));
          }),

        getPositions: (poolAddress, walletAddress) =>
          Effect.gen(function* () {
            const { rows } = yield* fetchPositionHeads(walletAddress, poolAddress);
            return rows.map((row) => ({ id: row.pubkey.toBase58() }));
          }),

        // Real on-chain position mark (trailing-stop / PnL source of truth).
        // Reads the position account's actual X/Y holdings and prices them at
        // the pool's token mints. This is what replaced the bin-drift heuristic
        // (`deposited × (1 − 0.5 × driftPct)`) whose phantom drawdowns — a
        // 5-bin drift is a 10% "loss" on a binStep-10 pool, i.e. a 0.5% price
        // move — fired the trailing stop every cycle and churned positions.
        // Deliberately fail-open: null on any read/pricing problem so the
        // decision loop falls back to the HODL-anchored mark and never fails
        // the cycle. Cached ~60s so the per-cycle value loop and the claim
        // path share one read.
        getPositionValueUsd: (poolAddress, positionPubKey) => {
          const cacheKey = `posval:${poolAddress}:${positionPubKey}`;
          const cached = positionValueCache.get(cacheKey);
          if (cached !== undefined && Date.now() - cached.fetchedAt < POSITION_VALUE_CACHE_TTL_MS) {
            return Effect.succeed(cached.value);
          }
          return Effect.gen(function* () {
            const dlmm = yield* getDlmm(poolAddress);
            const tokenXMint = dlmm.lbPair.tokenXMint.toBase58();
            const tokenYMint = dlmm.lbPair.tokenYMint.toBase58();
            // BR23: sliced mark read first; any anomaly/missing slice falls
            // back to the full SDK getPosition read (fail-closed).
            const slicedTotals = yield* fetchPositionMarkSlices(poolAddress, positionPubKey).pipe(
              Effect.catch(() => Effect.succeed(null)),
            );
            let totalXAmount: string;
            let totalYAmount: string;
            if (slicedTotals !== null) {
              totalXAmount = slicedTotals.totalX.toString();
              totalYAmount = slicedTotals.totalY.toString();
            } else {
              const position = yield* getPositionCached(dlmm, poolAddress, positionPubKey);
              const positionData = position.positionData;
              totalXAmount = positionData.totalXAmount.toString();
              totalYAmount = positionData.totalYAmount.toString();
            }
            // No static fallback prices: a fabricated mark would skip the
            // HODL-anchored fallback in the decision loop and could drive
            // trailing-stop / IL / dust decisions on made-up numbers. Live
            // prices only; any missing or non-positive leg fails open to null.
            const prices = yield* fetchTokenPrices([tokenXMint, tokenYMint], {
              useFallback: false,
            });
            const priceX = prices[tokenXMint];
            const priceY = prices[tokenYMint];
            if (priceX === undefined || priceX <= 0 || priceY === undefined || priceY <= 0) {
              return null;
            }
            const decimalsX = dlmm.tokenX.mint.decimals;
            const decimalsY = dlmm.tokenY.mint.decimals;
            const xUsd = (Number(totalXAmount) / 10 ** decimalsX) * priceX;
            const yUsd = (Number(totalYAmount) / 10 ** decimalsY) * priceY;
            const valueUsd = xUsd + yUsd;
            if (!Number.isFinite(valueUsd) || valueUsd <= 0) return null;
            positionValueCache.set(cacheKey, { fetchedAt: Date.now(), value: valueUsd });
            trimOldestCacheEntries(positionValueCache, 5000);
            return valueUsd;
          }).pipe(
            Effect.catch(() => {
              return Effect.succeed(null);
            }),
          );
        },

        // Atomic holdings for fill-proof reads (runner chase-up): a FRESH
        // (uncached) position read — a ≤15s cache entry could still show
        // pre-fill holdings — bounded by the RPC timeout so a stalled read
        // returns null instead of blocking the scan cycle. Fail-open to
        // null exactly like getPositionValueUsd — the consumer fails closed.
        getPositionTokenAmounts: (poolAddress, positionPubKey) =>
          Effect.gen(function* () {
            const dlmm = yield* getDlmm(poolAddress);
            const position = yield* Effect.tryPromise(() =>
              dlmm.getPosition(new PublicKey(positionPubKey)),
            );
            const positionData = position.positionData;
            return {
              amountXAtomic: BigInt(positionData.totalXAmount.toString()),
              amountYAtomic: BigInt(positionData.totalYAmount.toString()),
            };
          }).pipe(
            Effect.catch(() => Effect.succeed(null)),
            Effect.timeoutOrElse({
              duration: RPC_REQUEST_TIMEOUT_MS,
              orElse: () => Effect.succeed(null),
            }),
          ),

        // Direct single-account presence probe for pending-close resolution:
        // works even when the wallet-wide getProgramAccounts crawl fails and
        // reconcile falls back to the Data API.
        getPositionAccountExists: (positionPubKey) =>
          rpcCall((conn) =>
            conn
              .getAccountInfo(new PublicKey(positionPubKey), {
                dataSlice: { offset: 0, length: 1 },
              })
              .then((info) => info !== null && info.owner.equals(DLMM_PROGRAM_ID)),
          ),

        // BR3: same sliced discovery wallet-wide. Replaces
        // DLMM.getAllLbPairPositionsByUser (full position accounts + every
        // covering bin array + lbPair/reserve/mint crawls, ~12-40 KB per
        // position) with a 40 B head slice + an 8 B tail slice per position.
        // Return shape unchanged: {poolAddress, positionPubKey, lower/upper}.
        getAllWalletPositions: (walletAddress) =>
          Effect.gen(function* () {
            const { rows } = yield* fetchPositionSlices(walletAddress);
            const result: Array<{
              poolAddress: string;
              positionPubKey: string;
              lowerBinId: number | null;
              upperBinId: number | null;
            }> = [];
            for (const row of rows) {
              result.push({
                poolAddress: row.poolAddress,
                positionPubKey: row.pubkey,
                lowerBinId: row.lowerBinId,
                upperBinId: row.upperBinId,
              });
            }
            return result;
          }),

        // Explorer: pool-wide ownerless crawl (any owner's positions in one
        // DLMM pool). Identity + owner + range only — economics come from
        // getPositionDetail, which callers cap and expense-account.
        listPoolPositions: (poolAddress) =>
          Effect.gen(function* () {
            const { slot, rows } = yield* fetchPositionSlices(null, poolAddress);
            return {
              fetchedSlot: slot,
              discovered: rows.length,
              positions: rows.map((row) => ({
                positionPubKey: row.pubkey,
                owner: row.owner,
                lowerBinId: row.lowerBinId,
                upperBinId: row.upperBinId,
              })),
            };
          }),

        // Explorer: full position detail via the SDK read (cached). Fail-open
        // to null like getPositionValueUsd — a missing read must not fail a
        // whole explorer view; the caller labels the gap.
        getPositionDetail: (poolAddress, positionPubKey) =>
          Effect.gen(function* () {
            const dlmm = yield* getDlmm(poolAddress);
            const position = yield* getPositionCached(dlmm, poolAddress, positionPubKey);
            const data = position.positionData;
            return {
              positionPubKey,
              poolAddress,
              owner: data.owner?.toBase58() ?? null,
              feeOwner: data.feeOwner?.toBase58() ?? null,
              lowerBinId: data.lowerBinId,
              upperBinId: data.upperBinId,
              tokenXMint: dlmm.lbPair.tokenXMint.toBase58(),
              tokenYMint: dlmm.lbPair.tokenYMint.toBase58(),
              decimalsX: dlmm.tokenX.mint.decimals,
              decimalsY: dlmm.tokenY.mint.decimals,
              totalXAtomic: data.totalXAmount.toString(),
              totalYAtomic: data.totalYAmount.toString(),
              pendingFeeXAtomic: data.feeX.toString(),
              pendingFeeYAtomic: data.feeY.toString(),
              claimedFeeXAtomic: data.totalClaimedFeeXAmount?.toString() ?? null,
              claimedFeeYAtomic: data.totalClaimedFeeYAmount?.toString() ?? null,
              bins: (data.positionBinData ?? []).map((bin) => ({
                binId: bin.binId,
                positionXAtomic: bin.positionXAmount,
                positionYAtomic: bin.positionYAmount,
                positionLiquidity: bin.positionLiquidity,
                binLiquidity: bin.binLiquidity,
              })),
            };
          }).pipe(
            Effect.catch(() => Effect.succeed(null)),
            // Deadline like getPositionTokenAmounts: a stalled SDK read must
            // not hang a whole explorer view — fail-open to null per position.
            Effect.timeoutOrElse({
              duration: RPC_REQUEST_TIMEOUT_MS,
              orElse: () => Effect.succeed(null),
            }),
          ),

        getWalletPositionsFromDatapi: (walletAddress) =>
          Effect.gen(function* () {
            const baseUrl = config.meteoraDatapiBaseUrl;
            // 90s TTL caps duplicate /portfolio/open crawls within a scan cycle
            // (the wallet is reconciled once per cycle) without serving data so
            // stale that it outraces on-chain state on a fallback read.
            const positions = yield* effectGetOpenPositions(
              baseUrl,
              walletAddress,
              datapiPositionCache,
            );
            return positions
              .filter(
                (p) =>
                  p.poolAddress !== undefined &&
                  p.lowerBin !== undefined &&
                  p.upperBin !== undefined,
              )
              .map((p) => ({
                // The Data API positionId is the on-chain position pubkey for
                // open DLMM positions; the SDK reconcile matches on this.
                // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                poolAddress: (p as OpenPosition & { poolAddress: string }).poolAddress,
                positionPubKey: p.positionId,
                lowerBinId: p.lowerBin!,
                upperBinId: p.upperBin!,
              }));
          }).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `Failed to crawl Data API positions: ${underlyingErrorMessage(err)}`,
                  cause: err,
                }),
              ),
            ),
          ),

        simulateRebalance: (
          poolAddress,
          positionPubKey,
          newLowerBinId,
          newUpperBinId,
          strategySpec,
        ) =>
          Effect.gen(function* () {
            if (!wallet) {
              return yield* Effect.fail(
                new AdapterError({
                  message: "No wallet configured — cannot simulate an on-chain rebalance",
                  poolAddress,
                }),
              );
            }

            const dlmm = yield* getDlmm(poolAddress);
            const positionPubkey = new PublicKey(positionPubKey);
            // Fresh lbPair so the simulated deltas and the position read agree
            // on the active bin.
            yield* Effect.tryPromise(() => dlmm.refetchStates());
            const position = yield* Effect.tryPromise(() => dlmm.getPosition(positionPubkey));
            const positionData = position.positionData;

            const tokenXMint = dlmm.lbPair.tokenXMint.toBase58();
            const tokenYMint = dlmm.lbPair.tokenYMint.toBase58();
            const prices = yield* fetchTokenPrices([tokenXMint, tokenYMint]);
            const decimalsX = dlmm.tokenX.mint.decimals;
            const decimalsY = dlmm.tokenY.mint.decimals;
            // The position's real claimable fees — the measurable benefit of the
            // rebalance (they are harvested by the engine's own claim path).
            const feeXUsd =
              (Number(positionData.feeX.toString()) / 10 ** decimalsX) * (prices[tokenXMint] ?? 0);
            const feeYUsd =
              (Number(positionData.feeY.toString()) / 10 ** decimalsY) * (prices[tokenYMint] ?? 0);
            const estimatedFeesUsd = feeXUsd + feeYUsd;

            const plan = buildAtomicRebalancePlan({
              activeBinId: dlmm.lbPair.activeId,
              binStep: dlmm.lbPair.binStep,
              positionData,
              newLowerBinId,
              newUpperBinId,
              strategySpec,
            });
            if (plan === null) {
              return yield* Effect.fail(
                new AdapterError({
                  message: "Cannot simulate a rebalance with negative or empty token amounts",
                  poolAddress,
                }),
              );
            }
            const simulation = yield* Effect.tryPromise(() =>
              dlmm.simulateRebalancePosition(
                positionPubkey,
                positionData,
                false,
                false,
                plan.deposits,
                plan.withdraws,
              ),
            );

            // binArrayCost / bitmapExtensionCost are quoted in SOL (SDK rent
            // constants) — the real, on-chain cost of the rebalance.
            const rentCostSol = simulation.binArrayCost + simulation.bitmapExtensionCost;
            // Live SOL price when the leg fetch above resolved it; the
            // config price is only the fallback for non-SOL pools.
            const liveSolPrice = prices[SOL_MINT];
            const estimatedCostUsd =
              rentCostSol *
              (liveSolPrice != null && liveSolPrice > 0 ? liveSolPrice : config.solPriceUsd);
            const netBenefitUsd = estimatedFeesUsd - estimatedCostUsd;

            logger.info("rebalance simulation", {
              pool: poolAddress,
              position: positionPubKey,
              feeXUsd,
              feeYUsd,
              rentCostSol,
              newBinArrays: simulation.binArrayCount,
              netBenefitUsd,
            });

            return {
              estimatedFeesUsd,
              estimatedCostUsd,
              netBenefitUsd,
              source: "sdk-simulation" as const,
              // Raw claimable-fee atomics from the SAME fresh position read:
              // the USD estimate is 0 whenever a fee leg is unpriceable, so
              // fill proofs must key on these, not on estimatedFeesUsd.
              claimableFeeXAtomic: BigInt(positionData.feeX.toString()),
              claimableFeeYAtomic: BigInt(positionData.feeY.toString()),
            };
          }).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `Failed to simulate rebalance: ${underlyingErrorMessage(err)}`,
                  poolAddress,
                  cause: err,
                }),
              ),
            ),
          ),

        enterPosition: (poolAddress, lowerBinId, upperBinId, positionSizeUsd, options) =>
          Effect.gen(function* () {
            if (!wallet) {
              return yield* Effect.fail(
                new AdapterError({
                  message: "No wallet configured",
                }),
              );
            }

            const dlmm = yield* getDlmm(poolAddress);
            // Fresh lbPair before building the deposit: the SDK builds it
            // from lbPair.activeId with slippage tolerance, and the cached
            // instance can be up to DLMM_CACHE_TTL_MS old — a fast pool
            // moving past tolerance would fail preflight every cycle until
            // TTL expiry (AX-PERF review H1). Mirrors the rebalance paths.
            yield* Effect.tryPromise(() => dlmm.refetchStates());
            const pool = yield* api.getPoolState(poolAddress);

            const forceSingleSided = forcedSideFromEntryOptions(options);
            const { priceX, priceY } = yield* fetchEntryPrices(
              poolAddress,
              pool.tokenX,
              pool.tokenY,
              forceSingleSided,
            );

            const { tokenXDecimals, tokenYDecimals } = yield* resolveEntryDecimals(
              pool.tokenX,
              pool.tokenY,
              forceSingleSided,
            );

            const { requestedXAmount, requestedYAmount } = requestedEntryLegAmounts({
              forceSingleSided,
              positionSizeUsd,
              priceX,
              priceY,
              tokenXDecimals,
              tokenYDecimals,
            });

            yield* requireNonZeroEntryLegs(
              requestedXAmount,
              requestedYAmount,
              forceSingleSided,
              poolAddress,
            );

            // Check balances
            const { balanceX, balanceY, nativeSolBalance } = yield* readEntryBalances(
              pool.tokenX,
              pool.tokenY,
              forceSingleSided,
            );
            const { maxX, maxY } = resolveEntryMaxBalances(
              balanceX,
              balanceY,
              nativeSolBalance,
              pool.tokenX,
              pool.tokenY,
              forceSingleSided,
            );

            // Funding classification: two-sided when both legs cover their half
            // of the position; otherwise the SDK single-sided deposit path with
            // the held leg when it alone covers the full position size
            // (StrategyParameters.singleSidedX). "Short" means the leg cannot
            // fund its half — for a SOL leg that includes anything at or below
            // the gas reserve.
            const xShort = requestedXAmount > maxX;
            const yShort = requestedYAmount > maxY;
            const shortageX = `${pool.tokenX} required ${formatTokenAmount(requestedXAmount, tokenXDecimals)}, available ${formatTokenAmount(maxX, tokenXDecimals)}${pool.tokenX === SOL_MINT ? " after gas reserve" : ""}`;
            const shortageY = `${pool.tokenY} required ${formatTokenAmount(requestedYAmount, tokenYDecimals)}, available ${formatTokenAmount(maxY, tokenYDecimals)}${pool.tokenY === SOL_MINT ? " after gas reserve" : ""}`;

            const deposit = yield* resolveEntryDeposit({
              poolAddress,
              tokenX: pool.tokenX,
              tokenY: pool.tokenY,
              positionSizeUsd,
              priceX,
              priceY,
              tokenXDecimals,
              tokenYDecimals,
              requestedXAmount,
              requestedYAmount,
              maxX,
              maxY,
              xShort,
              yShort,
              shortageX,
              shortageY,
              forceSingleSided,
              stablecoinMints: config.stablecoinMints ?? new Set<string>(),
            });
            const {
              depositXAtomic,
              depositYAtomic,
              depositMode,
              singleSidedX,
              amountXUsd,
              amountYUsd,
            } = deposit;
            logEntryDepositMode(
              poolAddress,
              pool.tokenX,
              pool.tokenY,
              depositMode,
              depositXAtomic,
              depositYAtomic,
              positionSizeUsd,
              forceSingleSided,
            );

            yield* requirePositiveDepositAmounts(depositXAtomic, depositYAtomic, poolAddress);

            // On-chain zero-fill guard: a deposit leg can only land when the
            // range has bins on its side of the active bin (bins above active
            // hold X; bins below hold Y). Forced dip bands sit wholly below
            // (single-sided-Y) or above (single-sided-X). The same guard
            // derives the SDK active-bin slippage tolerance so a drifting
            // active bin fails simulation instead of landing 0/partial.
            const entrySlippage = yield* requireEntryRangeSlippage({
              activeBinId: Number(dlmm.lbPair.activeId),
              lowerBinId,
              upperBinId,
              depositXAtomic,
              depositYAtomic,
              forcedSide: forceSingleSided,
              binStep: Number(dlmm.lbPair.binStep),
              poolAddress,
            });

            const totalXAmount = new BN(depositXAtomic.toString());
            const totalYAmount = new BN(depositYAtomic.toString());

            const strategy = buildEntryStrategy(
              lowerBinId,
              upperBinId,
              options?.strategySpec,
              singleSidedX,
            );

            const positionKeypair = new Keypair();

            const tx = yield* Effect.tryPromise(() =>
              dlmm.initializePositionAndAddLiquidityByStrategy({
                positionPubKey: positionKeypair.publicKey,
                totalXAmount,
                totalYAmount,
                strategy,
                user: wallet.publicKey,
                slippage: entrySlippage,
              }),
            );

            const transactionLamports = getWalletSystemLamportsRequired(
              tx.instructions,
              wallet.publicKey,
            );
            const requiredLamports = transactionLamports + GAS_RESERVE_LAMPORTS;
            const actualSolBalance = yield* readNativeSolBalance({ force: true });
            yield* requireEntryGas(actualSolBalance, requiredLamports, poolAddress);

            // Fresh wallet baseline for the measured entry cost: only the
            // deposited non-SOL mints (both token programs) + forced native
            // SOL — never the cached/degraded wallet snapshot, and never the
            // full-holdings enumeration whose mint-decimal/price lookups used
            // to time out under the old 2s wrapper.
            const preEntry = yield* readWalletDeltaSnapshot(
              entrySnapshotMints({
                tokenXMint: pool.tokenX,
                tokenYMint: pool.tokenY,
                decimalsX: tokenXDecimals,
                decimalsY: tokenYDecimals,
                depositXAtomic: depositXAtomic.toString(),
                depositYAtomic: depositYAtomic.toString(),
              }),
            );

            tx.feePayer = wallet.publicKey;
            const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
              conn.getLatestBlockhash(),
            );
            tx.recentBlockhash = blockhash;
            applyLegacyTransactionGuards(tx, false, false);
            tx.sign(wallet, positionKeypair);

            // Capture the signature BEFORE sending: a lost send response means
            // the provider may have forwarded the entry, so it must surface as
            // an UNRESOLVED position (never a rollback/retry that duplicates it).
            const entrySignature = signedTransactionSignature(tx);
            const signature = yield* sendRawTransaction(tx.serialize(), {
              skipPreflight: false,
              preflightCommitment: "confirmed",
            }).pipe(
              Effect.catch((err) =>
                entrySignature !== null && isAmbiguousSendFailure(err)
                  ? Effect.fail(
                      new PositionEnterError({
                        message: `Entry ${entrySignature} send response lost — it may still land; do not resubmit a replacement`,
                        poolAddress,
                        positionPubKey: positionKeypair.publicKey.toBase58(),
                        outcome: "unknown",
                        stage: "send",
                        submittedTxSignature: entrySignature,
                        cause: err,
                      }),
                    )
                  : Effect.fail(err),
              ),
            );

            // Invalidate AFTER confirmation, like every other tx path. Invalidating
            // before the tx lands re-fills the cache with the pre-entry balance and
            // keeps serving that stale value for the whole 30s TTL.
            yield* confirmEntryOrFail(
              signature,
              lastValidBlockHeight,
              poolAddress,
              positionKeypair.publicKey.toBase58(),
            );
            yield* invalidateBalanceCaches;

            // Fill proof: the pre-broadcast guard keys on REQUESTED amounts,
            // but the SDK can still land 0/0 on-chain (field incident: prep
            // swap funded the wallet, deposit transferred nothing, ledger
            // booked the requested basis — a phantom position). Re-read the
            // confirmed position fresh (bounded retries); a proven zero-fill
            // is reaped via the exit path's empty-position machinery and the
            // entry FAILS so the caller books nothing. An unverified read
            // fails OPEN (the entry already landed) with a structured warn.
            const fill = yield* verifyFilledAmounts({
              dlmm,
              positionPubkey: positionKeypair.publicKey,
              poolAddress,
            });
            if (fill.verdict === "zero-fill" && fill.position !== null) {
              yield* reapEmptyPosition(dlmm, fill.position, positionKeypair.publicKey.toBase58());
              return yield* Effect.fail(
                new AdapterError({
                  message:
                    `zero-fill entry reaped: confirmed deposit landed 0/0 on-chain for pool ${poolAddress} ` +
                    `(requested X=${depositXAtomic} Y=${depositYAtomic}); refusing to book phantom basis`,
                  poolAddress,
                }),
              );
            }

            // Measured entry cost basis: cash out (deposit + rent + fee + wrap)
            // minus the deposit. Stored on the position so the exit can keep
            // realized PnL deposit-only. A read failure fails OPEN (the entry
            // already landed) — realized PnL on that position then stays gross
            // of rent, which is the pre-fix behaviour, never a fabricated value.
            // The deposit basis is the requested atomic amount, now backed by
            // the fill proof above (positive on-chain, or unverified-but-
            // landed). The rent leg comes from the SOL wallet delta, not from
            // these amounts.
            const entryOverheadUsd = yield* measureEntryOverhead({
              before: preEntry,
              tokenXMint: pool.tokenX,
              tokenYMint: pool.tokenY,
              decimalsX: tokenXDecimals,
              decimalsY: tokenYDecimals,
              priceX,
              priceY,
              depositXAtomic: depositXAtomic.toString(),
              depositYAtomic: depositYAtomic.toString(),
              positionPubKey: positionKeypair.publicKey.toBase58(),
            });

            return {
              positionPubKey: positionKeypair.publicKey.toBase58(),
              txSignature: signature,
              depositMode,
              amountXUsd,
              amountYUsd,
              entryOverheadUsd,
              // Zero-fill already failed above; only a verified fill or the
              // fail-open unverified verdict can reach this return.
              fillVerified: fill.verdict === "filled",
            };
          }).pipe(
            // The adapter's declared error channel is `AdapterError`; the
            // structural ENTER outcome is carried in `cause` and unwrapped by
            // the engine (`positionEnterErrorFrom`) so an ambiguous funded
            // ENTER never follows the definite-failure path.
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `Failed to enter position: ${String(err)}`,
                  poolAddress,
                  cause: err,
                }),
              ),
            ),
            Effect.ensuring(invalidateBalanceCaches),
          ),

        exitPosition: (poolAddress, positionPubKey, options) =>
          Effect.gen(function* () {
            if (!wallet) {
              return yield* Effect.fail(
                new AdapterError({
                  message: "No wallet configured",
                }),
              );
            }

            const positionPubkey = new PublicKey(positionPubKey);
            const dlmm = yield* getDlmm(poolAddress);
            // Authoritative on-chain mints: every return below carries them so
            // settlement attribution never has to trust scan-pool mints.
            const tokenXMint = dlmm.lbPair.tokenXMint.toBase58();
            const tokenYMint = dlmm.lbPair.tokenYMint.toBase58();

            const position = yield* Effect.tryPromise(() => dlmm.getPosition(positionPubkey));
            const positionData = position.positionData;
            const lowerBinId = positionData.lowerBinId;
            const upperBinId = positionData.upperBinId;

            // Empty-position reap: a position with zero principal on-chain cannot
            // be withdrawn via `removeLiquidity` — the SDK dereferences
            // `activeBins[0].binId` and THROWS for an empty account (the
            // on-chain observation that made a live EXIT decision fail every
            // cycle while the heuristic PIP mark kept showing phantom value).
            // Detect the empty state up front (one `isZero` check on data we
            // already hold), best-effort reclaim rent via `closePositionIfEmpty`,
            // and return an `isEmptyReap` result so the caller settles the ledger
            // as a no-op cleanup instead of a fabricated loss. Reclaiming the
            // account also removes it from the wallet's on-chain set, so the next
            // reconcile's chain-delete loop is a no-op and the ghost is not
            // re-discovered as an "external position".
            if (isEmptyExitPosition(positionData)) {
              const txSignature = yield* reapEmptyPosition(
                dlmm,
                position,
                positionPubkey.toBase58(),
              );
              return {
                txSignature,
                withdrawnXAtomic: "0",
                withdrawnYAtomic: "0",
                tokenXMint,
                tokenYMint,
                withdrawnUsd: 0,
                pendingFeeXAtomic: "0",
                pendingFeeYAtomic: "0",
                pendingFeeUsd: 0,
                sweptRewards: [],
                isEmptyReap: true,
              };
            }

            // Pre-close snapshot of the exact on-chain amounts about to be
            // withdrawn. The close batch (`shouldClaimAndClose`) sweeps these
            // accrued swap fees AND LM rewards on-chain, so withdrawn =
            // principal + pending fees. The *ExcludeTransferFee variants equal
            // gross for plain SPL and are correct (net-of-fee) for token-2022.
            //
            // Issue #205: the SDK snapshot can understate the actual withdrawal
            const rewardOneAtomic = positionData.rewardOneExcludeTransferFee;
            const rewardTwoAtomic = positionData.rewardTwoExcludeTransferFee;
            // Reward slots (mint + pending atomic), resolved once and shared by
            // the same-mint reward exclusion on the measured withdrawal delta
            // and the sweptRewards ledger below.
            const rewardSlots = buildExitRewardSlots(
              dlmm.lbPair.rewardInfos,
              rewardOneAtomic,
              rewardTwoAtomic,
            );

            // Pre-close wallet baseline on ONLY the pool's non-SOL mints (both
            // token programs) + FORCED native SOL, no price lookups. A timed
            // out / degraded cached snapshot must not become a fake empty
            // holdings map (which overstated withdrawals), and the per-mint
            // SPL read is decoupled from the native SOL deadline.
            const exitMints = exitSnapshotMints(
              tokenXMint,
              tokenYMint,
              dlmm.tokenX.mint.decimals,
              dlmm.tokenY.mint.decimals,
            );
            const preClose = yield* readWalletDeltaSnapshot(exitMints);
            const beforeHeld = preClose.held;
            const beforeNativeSol = preClose.nativeSol;

            const txs = yield* Effect.tryPromise(() =>
              dlmm.removeLiquidity({
                user: wallet.publicKey,
                position: positionPubkey,
                fromBinId: lowerBinId,
                toBinId: upperBinId,
                bps: new BN(10000),
                shouldClaimAndClose: true,
              }),
            ).pipe(
              Effect.catch((err) =>
                Effect.fail(
                  new PositionCloseError({
                    message: `Failed to build close: ${underlyingErrorMessage(err)}`,
                    poolAddress,
                    positionPubKey: positionPubkey.toBase58(),
                    outcome: "not_submitted",
                    stage: "build",
                    confirmedTxSignatures: [],
                    submittedTxSignature: null,
                    failedIndex: null,
                    transactionCount: 0,
                    cause: err,
                  }),
                ),
              ),
            );

            const snapshotWithdrawnXAtomic = positionData.totalXAmountExcludeTransferFee
              .add(positionData.feeXExcludeTransferFee)
              .toString();
            const snapshotWithdrawnYAtomic = positionData.totalYAmountExcludeTransferFee
              .add(positionData.feeYExcludeTransferFee)
              .toString();
            // Capture pre/post token deltas when a later close tx fails after
            // an earlier one already confirmed: the partial withdrawal must be
            // attributable instead of disappearing from the ledger.
            const txSignatures = yield* broadcastCloseTransactions(
              txs,
              positionPubkey.toBase58(),
              poolAddress,
            ).pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  if (
                    error instanceof PositionCloseError &&
                    error.confirmedTxSignatures.length > 0
                  ) {
                    const postPartial = yield* readWalletDeltaSnapshot(exitMints);
                    const partial = settleMeasuredWithdrawals(
                      beforeHeld,
                      beforeNativeSol,
                      postPartial.held,
                      postPartial.nativeSol,
                      tokenXMint,
                      tokenYMint,
                      snapshotWithdrawnXAtomic,
                      snapshotWithdrawnYAtomic,
                      rewardSlots,
                      positionPubkey.toBase58(),
                    );
                    return yield* Effect.fail(
                      new PositionCloseError({
                        message: error.message,
                        poolAddress: error.poolAddress,
                        positionPubKey: error.positionPubKey,
                        outcome: error.outcome,
                        stage: error.stage,
                        confirmedTxSignatures: error.confirmedTxSignatures,
                        submittedTxSignature: error.submittedTxSignature,
                        failedIndex: error.failedIndex,
                        transactionCount: error.transactionCount,
                        partialWithdrawal: {
                          tokenXMint,
                          tokenYMint,
                          withdrawnXAtomic: partial.withdrawnXAtomic,
                          withdrawnYAtomic: partial.withdrawnYAtomic,
                          withdrawnXMeasured: partial.withdrawnXMeasured,
                          withdrawnYMeasured: partial.withdrawnYMeasured,
                        },
                        cause: error.cause,
                      }),
                    );
                  }
                  return yield* Effect.fail(error);
                }),
              ),
            );

            // Prefer the measured wallet delta (post-close minus pre-close) per
            // leg. The delta includes swept fees/rewards (shouldClaimAndClose),
            // which is exactly what the settlement must sell — same-mint rewards
            // are excluded because the exit books them separately. Falls back to
            // the SDK snapshot when the delta is unmeasurable or non-positive.
            //
            // The post-close read runs AFTER the close txs have confirmed, so a
            // slow read here only delays the accounting (never the exit) — give
            // it a generous deadline so the measured delta survives a degraded
            // RPC instead of silently booking the understating snapshot.
            const afterSnapshot = yield* readWalletDeltaSnapshot(exitMints);
            const { withdrawnXAtomic, withdrawnYAtomic, withdrawnXMeasured, withdrawnYMeasured } =
              settleMeasuredWithdrawals(
                beforeHeld,
                beforeNativeSol,
                afterSnapshot.held,
                afterSnapshot.nativeSol,
                tokenXMint,
                tokenYMint,
                snapshotWithdrawnXAtomic,
                snapshotWithdrawnYAtomic,
                rewardSlots,
                positionPubkey.toBase58(),
              );
            const pendingFeeXAtomic = positionData.feeXExcludeTransferFee.toString();
            const pendingFeeYAtomic = positionData.feeYExcludeTransferFee.toString();

            // USD pricing is best-effort and runs ONLY after the close txs land —
            // it must never abort or delay removing bleeding liquidity. Any
            // failure resolves the USD legs to null (never 0, never the mark) so
            // the caller books a NULL realized PnL; atomics are always returned.
            const solSnapshotAtomic = solSnapshotAtomicFor({
              tokenXMint,
              tokenYMint,
              snapshotXAtomic: snapshotWithdrawnXAtomic,
              snapshotYAtomic: snapshotWithdrawnYAtomic,
            });
            const accounting = yield* priceExitAccounting(
              dlmm,
              tokenXMint,
              tokenYMint,
              rewardSlots,
              withdrawnXAtomic,
              withdrawnYAtomic,
              pendingFeeXAtomic,
              pendingFeeYAtomic,
              {
                beforeNativeSol,
                afterNativeSol: afterSnapshot.nativeSol,
                solSnapshotAtomic,
                withdrawnXMeasured,
                withdrawnYMeasured,
                solRewardAtomic: rewardAtomicForMint(rewardSlots, SOL_MINT),
              },
            );

            // Cash spent at entry beyond the deposit (rent + entry fee + wrap)
            // comes BACK as a rent refund inside the measured withdrawal delta
            // above. Subtracting it here keeps both sides of realized PnL
            // deposit-only: a dead-flat round trip books ~0, not +rent. Absent
            // (legacy rows / unmeasured entry) subtracts nothing.
            const grossWithdrawnUsd = accounting.grossWithdrawnUsd;
            const { entryOverheadUsd, withdrawnUsd } = applyExitEntryOverhead(
              grossWithdrawnUsd,
              options?.entryOverheadUsd,
            );

            return {
              txSignature: txSignatures[0] ?? "batch-confirmed",
              txSignatures,
              withdrawnXAtomic,
              withdrawnYAtomic,
              tokenXMint,
              tokenYMint,
              withdrawnUsd,
              grossWithdrawnUsd,
              entryOverheadUsd,
              directLegProceedsUsd: accounting.directLegProceedsUsd,
              directLegAtomics: accounting.directLegAtomics,
              pendingFeeXAtomic,
              pendingFeeYAtomic,
              pendingFeeUsd: accounting.pendingFeeUsd,
              sweptRewards: accounting.sweptRewards,
            };
          }).pipe(
            Effect.catch((err) =>
              Effect.fail(
                err instanceof PositionCloseError
                  ? err
                  : new AdapterError({
                      message: `Failed to exit position: ${String(err)}`,
                      poolAddress,
                      cause: err,
                    }),
              ),
            ),
            Effect.ensuring(invalidateBalanceCaches),
          ),

        rebalancePosition: (
          poolAddress,
          positionPubKey,
          newLowerBinId,
          newUpperBinId,
          topUp,
          strategySpec,
        ) =>
          Effect.gen(function* () {
            if (!wallet) {
              return yield* Effect.fail(
                new AdapterError({
                  message: "No wallet configured",
                }),
              );
            }

            const dlmm = yield* getDlmm(poolAddress);
            const positionPubkey = new PublicKey(positionPubKey);
            yield* Effect.tryPromise(() => dlmm.refetchStates());
            const position = yield* Effect.tryPromise(() => dlmm.getPosition(positionPubkey));
            const positionData = position.positionData;
            // Pre-rebalance on-chain amounts (already read above — no extra
            // RPC): the post-confirm fill proof compares against these to
            // detect a topUp that never landed.
            const preAmounts: FilledAmounts = {
              amountXAtomic: BigInt(positionData.totalXAmount.toString()),
              amountYAtomic: BigInt(positionData.totalYAmount.toString()),
            };

            const plan = buildAtomicRebalancePlan({
              activeBinId: dlmm.lbPair.activeId,
              binStep: dlmm.lbPair.binStep,
              positionData,
              newLowerBinId,
              newUpperBinId,
              ...(topUp ? { topUp } : undefined),
              strategySpec,
            });
            if (plan === null) {
              return yield* Effect.fail(
                new AdapterError({
                  message: "Cannot execute a rebalance with negative or empty token amounts",
                  poolAddress,
                }),
              );
            }
            // Simulation first: the response carries the quoted amounts and the
            // bin-array/bitmap coverage the instruction builder needs.
            const simulation = yield* Effect.tryPromise(() =>
              dlmm.simulateRebalancePosition(
                positionPubkey,
                positionData,
                false,
                false,
                plan.deposits,
                plan.withdraws,
              ),
            );
            const { initBinArrayInstructions, rebalancePositionInstruction } =
              yield* Effect.tryPromise(() =>
                dlmm.rebalancePosition(
                  simulation,
                  new BN(MAX_ACTIVE_BIN_SLIPPAGE),
                  wallet.publicKey,
                  REBALANCE_SLIPPAGE_PERCENT,
                ),
              );

            const txSignatures: string[] = [];
            // New bin arrays must exist on-chain before the rebalance
            // instruction references them — send and confirm their init
            // transactions first. A failure here leaves the position itself
            // untouched (only rent for the new arrays is spent).
            for (
              let i = 0;
              i < initBinArrayInstructions.length;
              i += MAX_INIT_BIN_ARRAY_IXS_PER_TX
            ) {
              const chunk = initBinArrayInstructions.slice(i, i + MAX_INIT_BIN_ARRAY_IXS_PER_TX);
              txSignatures.push(yield* sendInstructions(chunk));
            }
            txSignatures.push(yield* sendInstructions(rebalancePositionInstruction));
            yield* invalidateBalanceCaches;

            // Fill proof (same guard as entry): a rebalance that landed 0/0
            // is reaped and failed; a topUp whose amounts are exactly the
            // pre-rebalance amounts never landed and must not be booked as
            // new basis by the caller. Unverified reads fail open.
            const fill = yield* verifyFilledAmounts({
              dlmm,
              positionPubkey,
              poolAddress,
              preAmounts,
              topUp,
            });
            if (fill.verdict === "zero-fill" && fill.position !== null) {
              yield* reapEmptyPosition(dlmm, fill.position, positionPubKey);
              return yield* Effect.fail(
                new AdapterError({
                  message:
                    `zero-fill rebalance reaped: atomic rebalance landed 0/0 on-chain for position ${positionPubKey} ` +
                    `in pool ${poolAddress}; refusing to book reshaped basis`,
                  poolAddress,
                }),
              );
            }
            if (fill.verdict === "top-up-missing") {
              return yield* Effect.fail(
                new AdapterError({
                  message:
                    `[fill-verify] rebalance top-up did not land: amounts unchanged on-chain for position ${positionPubKey} ` +
                    `in pool ${poolAddress}; refusing to book topUp basis`,
                  poolAddress,
                }),
              );
            }

            logger.info("atomic rebalance executed", {
              pool: poolAddress,
              position: positionPubKey,
              newLowerBinId,
              newUpperBinId,
              txSignatures,
            });

            return { positionPubKey, txSignatures };
          }).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `Failed to atomically rebalance position: ${underlyingErrorMessage(err)}`,
                  poolAddress,
                  cause: err,
                }),
              ),
            ),
          ),

        claimFees: (
          poolAddress,
          positionPubKey,
          platformFeeRate,
          revenueShareEnabled,
          revenueShareOperatorPct,
          feeWalletAddress,
        ) =>
          // oxlint-disable-next-line complexity -- claim boundaries, platform transfer, and result assembly.
          Effect.gen(function* () {
            if (!wallet) {
              return yield* Effect.fail(
                new AdapterError({
                  message: "No wallet configured",
                }),
              );
            }

            const dlmm = yield* getDlmm(poolAddress);

            // Fresh read (BR5 review): claim amounts are booked from this
            // snapshot — a ≤15 s stale pending figure would misstate them.
            // The cache still dedupes the value/harvest-gate reads around it.
            const position = yield* Effect.tryPromise(() =>
              dlmm.getPosition(new PublicKey(positionPubKey)),
            );

            const feeX = Number(position.positionData.feeX.toString());
            const feeY = Number(position.positionData.feeY.toString());

            if (feeX === 0 && feeY === 0) {
              return {
                txSignature: "",
                feeX: 0,
                feeY: 0,
                platformFeeX: 0,
                platformFeeY: 0,
                netFeeX: 0,
                netFeeY: 0,
                netFeesUsd: 0,
              };
            }

            const txs = yield* Effect.tryPromise(() =>
              dlmm.claimSwapFee({
                owner: wallet.publicKey,
                position: position,
              }),
            );

            // Preserve SDK transaction boundaries: never flatten multi-tx SDK
            // output into one transaction (duplicate CU instructions / >1232B).
            const claimTxs = txs.filter((tx) => tx.instructions.length > 0);
            if (claimTxs.length === 0) {
              return {
                txSignature: "",
                feeX: 0,
                feeY: 0,
                platformFeeX: 0,
                platformFeeY: 0,
                netFeeX: 0,
                netFeeY: 0,
                netFeesUsd: 0,
              };
            }

            const feeWallet = feeWalletAddress ?? "";
            const operatorWalletAddress = wallet.publicKey.toBase58();
            const revenueShare = calculateRevenueShare(
              feeX,
              feeY,
              platformFeeRate,
              revenueShareEnabled ?? false,
              revenueShareOperatorPct ?? 0,
              feeWallet,
              operatorWalletAddress,
            );
            let settled = yield* settleRevenueShare(dlmm, revenueShare, feeWallet, poolAddress);

            const claimSignatures: string[] = [];
            for (const sdkTx of claimTxs) {
              const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
                conn.getLatestBlockhash(),
              );
              const tx = new Transaction({
                feePayer: wallet.publicKey,
                recentBlockhash: blockhash,
              });
              tx.add(...sdkTx.instructions);
              applyLegacyTransactionGuards(tx, false, false);
              const wireSize = legacyTransactionWireSizeOrNull(tx);
              if (wireSize === null || wireSize > PACKET_DATA_SIZE) {
                const sizeText = wireSize === null ? `>${PACKET_DATA_SIZE}` : String(wireSize);
                const message = `[tx-size] claim transaction is ${sizeText} bytes > ${PACKET_DATA_SIZE}-byte Solana limit — refusing to broadcast`;
                logger.error(message, { pool: poolAddress, wireSize, limit: PACKET_DATA_SIZE });
                return yield* Effect.fail(new AdapterError({ message }));
              }
              tx.sign(wallet);
              const signature = yield* sendRawTransaction(tx.serialize(), {
                skipPreflight: false,
                preflightCommitment: "confirmed",
              });
              yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
              claimSignatures.push(signature);
            }
            yield* invalidateBalanceCaches;

            let feeTransferTxSignature: string | undefined;
            if (settled.transferInstructions.length > 0) {
              const transferInstructions = settled.transferInstructions;
              const transferResult = yield* Effect.gen(function* () {
                const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
                  conn.getLatestBlockhash(),
                );
                const tx = new Transaction({
                  feePayer: wallet!.publicKey,
                  recentBlockhash: blockhash,
                });
                tx.add(...transferInstructions);
                applyLegacyTransactionGuards(tx, false, true);
                const wireSize = legacyTransactionWireSizeOrNull(tx);
                if (wireSize === null || wireSize > PACKET_DATA_SIZE) {
                  const sizeText = wireSize === null ? `>${PACKET_DATA_SIZE}` : String(wireSize);
                  const message = `[tx-size] platform fee transfer transaction is ${sizeText} bytes > ${PACKET_DATA_SIZE}-byte Solana limit — refusing to broadcast`;
                  logger.error(message, { pool: poolAddress, wireSize, limit: PACKET_DATA_SIZE });
                  return yield* Effect.fail(new AdapterError({ message }));
                }
                tx.sign(wallet!);
                const signature = yield* sendRawTransaction(tx.serialize(), {
                  skipPreflight: false,
                  preflightCommitment: "confirmed",
                });
                yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
                return signature;
              }).pipe(Effect.result);
              if (transferResult._tag === "Success") {
                feeTransferTxSignature = transferResult.success;
              } else {
                logger.warn(
                  "Platform fee transfer failed after claim — operator keeps full share",
                  {
                    pool: poolAddress,
                    error: underlyingErrorMessage(transferResult.failure),
                  },
                );
                settled = {
                  transferInstructions: [],
                  actualPlatformFeeX: 0,
                  actualPlatformFeeY: 0,
                  actualOperatorFeeX: 0,
                  actualOperatorFeeY: 0,
                };
              }
              yield* invalidateBalanceCaches;
            }
            const signature = claimSignatures.at(-1) ?? "";
            const netFeeX = feeX - settled.actualPlatformFeeX;
            const netFeeY = feeY - settled.actualPlatformFeeY;
            // Mint-based USD of the NET claim (null when either leg is
            // unpriceable so callers fail the compound gate closed instead of
            // booking a symbol-based mis-estimate). Best-effort: must not fail
            // an already-confirmed claim.
            const netFeesUsd = yield* priceNetClaimUsd(dlmm, netFeeX, netFeeY);

            return buildClaimFeesResult(
              signature,
              feeX,
              feeY,
              netFeeX,
              netFeeY,
              netFeesUsd,
              settled,
              feeTransferTxSignature,
            );
          }).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `Failed to claim fees: ${String(err)}`,
                  poolAddress,
                  cause: err,
                }),
              ),
            ),
          ),

        // Economic harvest gate input (Robinhood rule 10): the position's
        // PENDING claimable swap fees priced in USD, read before any claim tx.
        // Mirrors the claimFees pricing above but on the gross pending
        // feeX/feeY (no platform split yet) — the gate compares against the
        // whole claimable amount. Null when either leg is unpriceable so
        // callers fail CLOSED (skip this cycle; exit sweep still credits).
        // Fails on read errors; the gate also fails closed on failure.
        getClaimableFeesUsd: (poolAddress, positionPubKey) =>
          Effect.gen(function* () {
            const dlmm = yield* getDlmm(poolAddress);
            const position = yield* getPositionCached(dlmm, poolAddress, positionPubKey);

            const feeX = Number(position.positionData.feeX.toString());
            const feeY = Number(position.positionData.feeY.toString());
            if (feeX === 0 && feeY === 0) return 0;

            const tokenXMint = dlmm.lbPair.tokenXMint.toBase58();
            const tokenYMint = dlmm.lbPair.tokenYMint.toBase58();
            const prices = yield* fetchTokenPrices([tokenXMint, tokenYMint], {
              useFallback: false,
            }).pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)));
            const priceX = prices[tokenXMint];
            const priceY = prices[tokenYMint];
            if (priceX == null || priceX <= 0 || priceY == null || priceY <= 0) return null;
            return (
              (feeX / 10 ** dlmm.tokenX.mint.decimals) * priceX +
              (feeY / 10 ** dlmm.tokenY.mint.decimals) * priceY
            );
          }).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `Failed to read claimable fees: ${String(err)}`,
                  poolAddress,
                  cause: err,
                }),
              ),
            ),
          ),
        // Pending LM rewards for the TA-exhaustion P&L projection: the close
        // sweeps rewardOne/rewardTwo and the ledger counts their priced value.
        // Null when any pending slot is unpriceable (unknown mint / missing
        // price or decimals) - callers treat null as unknown, never zero.
        getClaimableRewardsUsd: (poolAddress, positionPubKey) =>
          Effect.gen(function* () {
            const dlmm = yield* getDlmm(poolAddress);
            const position = yield* getPositionCached(dlmm, poolAddress, positionPubKey);
            const slots = buildRewardClaimSlots(
              dlmm.lbPair.rewardInfos,
              // Net of a Token-2022 transfer fee, matching exitPosition's
              // rewardOne/TwOExcludeTransferFee valuation (gross amounts would
              // overstate the swept proceeds in the TA projection).
              Number(position.positionData.rewardOneExcludeTransferFee.toString()),
              Number(position.positionData.rewardTwoExcludeTransferFee.toString()),
            );
            if (slots.length === 0) return 0;
            const pricedMints = slots
              .map((slot) => rewardMintOrUnknown(slot.mint))
              .filter((mint) => mint !== "unknown");
            const prices = yield* fetchRewardPrices(pricedMints);
            const rewards = yield* priceRewardClaimSlots(slots, prices, poolAddress);
            if (rewards.some((reward) => reward.amountUsd === null)) return null;
            return rewards.reduce((sum, reward) => sum + (reward.amountUsd ?? 0), 0);
          }).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `Failed to read claimable rewards: ${String(err)}`,
                  poolAddress,
                  cause: err,
                }),
              ),
            ),
          ),
        convertClaimedFees: (poolAddress, destination, feeX, feeY) =>
          Effect.gen(function* () {
            if (!wallet)
              return yield* Effect.fail(new AdapterError({ message: "No wallet configured" }));
            yield* requireConvertibleFees(feeX, feeY);
            const meta = yield* getPoolImmutableMeta(poolAddress);
            const targetMint = destination === "accumulate-sol" ? SOL_MINT : USDC_MINT;
            // Per-leg isolation: a leg swap that fails must not abandon the
            // other leg's proceeds. The failure is recorded structurally so the
            // engine can warn + audit it (cash left in the wallet as Token-X
            // is a real, visible outcome — not a silent swallow).
            // Each leg's PRE-swap USD is attached so the engine debits
            // conversion slippage only against legs that actually converted.
            // `feeX`/`feeY` here are the NET claim amounts (the engine passes
            // `result.netFeeX`/`netFeeY`), matching the booked `netFeesUsd`.
            const inputUsdByMint = yield* priceClaimInputLegsUsd(meta, feeX, feeY);
            const converted = yield* convertFeeLegs(
              poolAddress,
              [meta.tokenXMint, meta.tokenYMint],
              [feeX, feeY],
              targetMint,
              inputUsdByMint,
            );
            if (!converted.legResults.some((leg) => leg.status === "converted"))
              return yield* Effect.fail(
                new AdapterError({
                  message: "No supported fee token was converted",
                  poolAddress,
                  // Preserve every attempted leg's identity (mint, amount,
                  // per-leg error/signature): an aggregate mint-less failure
                  // throws away the audit evidence the caller needs.
                  legResults: converted.legResults,
                }),
              );
            // An unmeasured converted receipt keeps the aggregate UNKNOWN: the
            // engine preserves the leg's signature but books no output USD, so a
            // partial subtotal can never become a fabricated conversion loss.
            const outputUsd =
              converted.outputAtomic === null
                ? null
                : yield* priceConvertedOutput(targetMint, converted.outputAtomic);
            return {
              destination,
              outputAtomic: converted.outputAtomic,
              outputUsd,
              txSignatures: converted.signatures,
              legResults: converted.legResults,
            };
          }),

        claimRewards: (poolAddress, positionPubKey) =>
          Effect.gen(function* () {
            if (!wallet) {
              return yield* Effect.fail(
                new AdapterError({
                  message: "No wallet configured",
                }),
              );
            }

            const dlmm = yield* getDlmm(poolAddress);
            // Fresh read (BR5 review): booked claim amounts must not come
            // from a ≤15 s stale snapshot (see claimFees).
            const position = yield* Effect.tryPromise(() =>
              dlmm.getPosition(new PublicKey(positionPubKey)),
            );

            // Net-of-transfer-fee pending amounts: the wallet RECEIVES the
            // ExcludeTransferFee figure, so booking the gross rewardOne/Two
            // overstates Token-2022 farm income (same basis
            // getClaimableRewardsUsd already uses).
            const pendingOne = Number(position.positionData.rewardOneExcludeTransferFee.toString());
            const pendingTwo = Number(position.positionData.rewardTwoExcludeTransferFee.toString());
            // ConcreteFunctionType gate: post-0.12.0 pools are LimitOrder-xor-
            // LiquidityMining. Legacy pools predate the field and read 0
            // (LimitOrder) — pending reward amounts are objective proof that
            // rewards streamed to this position, so they still claim (real
            // yield is never abandoned on a legacy field default).
            // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
            const concreteFunctionType = (dlmm.lbPair as { concreteFunctionType?: number })
              .concreteFunctionType;
            if (!hasPendingRewards(pendingOne, pendingTwo)) {
              return {
                skipped: true,
                skipReason: skipReasonForEmptyRewards(concreteFunctionType),
                txSignatures: [],
                rewards: [],
              };
            }

            const claimTxs = yield* Effect.tryPromise(() =>
              dlmm.claimAllLMRewards({ owner: wallet.publicKey, positions: [position] }),
            );
            if (!claimTxs || claimTxs.length === 0) {
              return {
                skipped: true,
                skipReason: "no claimable rewards",
                txSignatures: [],
                rewards: [],
              };
            }

            const txSignatures = yield* broadcastRewardClaimTxs(claimTxs);
            yield* invalidateBalanceCaches;

            // Slot mapping per the DLMM layout: rewardOne ↔ rewardInfos[0],
            // rewardTwo ↔ rewardInfos[1]. An all-1s mint means the slot is
            // inactive — record the mint as "unknown" and skip USD valuation.
            const slots = buildRewardClaimSlots(dlmm.lbPair.rewardInfos, pendingOne, pendingTwo);
            const pricedMints = slots
              .map((s) => rewardMintOrUnknown(s.mint))
              .filter((m) => m !== "unknown");
            const prices = yield* fetchRewardPrices(pricedMints);
            const rewards = yield* priceRewardClaimSlots(slots, prices, poolAddress);

            logger.info("LM rewards claimed", {
              pool: poolAddress,
              position: positionPubKey,
              rewards,
              txSignatures,
            });

            return { skipped: false, skipReason: null, txSignatures, rewards };
          }).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `Failed to claim rewards: ${String(err)}`,
                  poolAddress,
                  cause: err,
                }),
              ),
            ),
          ),

        reportFeeCollection(event) {
          // Revenue telemetry honors the same opt-out flag as feedback —
          // posting fee events must not bypass PRISM_FEEDBACK_OPT_OUT.
          if (config.feedbackOptOut) return Effect.void;
          return Effect.gen(function* () {
            const installId = yield* getOrCreateInstallId();
            const apiKey = readApiKey();
            const headers: RequestHeaders = { "Content-Type": "application/json" };
            if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
            const res = yield* Effect.tryPromise({
              try: () =>
                fetch("https://prism-api.irfndi.workers.dev/v1/revenue/log", {
                  method: "POST",
                  headers,
                  body: JSON.stringify({ ...event, installId }),
                  signal: AbortSignal.timeout(10_000),
                }),
              // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
              catch: (cause) => cause as Error,
            });
            if (!res.ok) {
              logger.warn("Revenue report failed:", res.status);
            }
          }).pipe(
            Effect.catch((err) =>
              Effect.sync(() => logger.warn("Revenue report failed:", String(err))),
            ),
          );
        },

        discoverPools: (scanOrdinal) =>
          Effect.gen(function* () {
            const baseUrl =
              config.meteoraPoolsUrl ||
              "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=tvl:desc";
            const requestedPage =
              scanOrdinal === undefined
                ? null
                : selectRecurringDiscoveryPage({
                    scanOrdinal,
                    pageCount: recurringDiscoveryPageCount,
                  });
            if (scanOrdinal !== undefined && requestedPage === null) {
              return yield* Effect.fail(
                new DiscoverPoolsError({
                  message: `Invalid recurring discovery scan ordinal ${scanOrdinal}`,
                  url: baseUrl,
                }),
              );
            }
            // BR6: recurring consumers keep at most 50 pools after the TVL
            // filter (.slice(0, 50) below). Cap their page size at 100 = 2x
            // slice headroom; one-shot calls keep the operator URL's size,
            // defaulting to 1000 when it has no page_size override.
            const pageSize = Math.min(safeMeteoraPageSize(baseUrl) ?? 1000, 100);
            // Non-recurring (one-shot) callers keep their operator URL
            // verbatim; the BR6 cap binds the recurring per-cycle path.
            const url =
              requestedPage === null
                ? baseUrl
                : buildMeteoraDiscoveryPageUrl({
                    baseUrl,
                    page: requestedPage,
                    pageSize,
                  });
            if (url === null) {
              return yield* Effect.fail(
                new DiscoverPoolsError({
                  message: `Invalid Meteora discovery URL ${baseUrl}`,
                  url: baseUrl,
                }),
              );
            }
            const res = yield* Effect.tryPromise({
              try: () => fetch(url, { signal: AbortSignal.timeout(10_000) }),
              catch: (cause) =>
                new DiscoverPoolsError({
                  message: `Network error fetching ${url}: ${String(cause)}`,
                  url,
                  cause,
                }),
            });
            if (!res.ok) {
              logger.warn("Pool discovery: Meteora API returned non-OK", {
                url,
                status: res.status,
              });
              return yield* Effect.fail(
                new DiscoverPoolsError({
                  message: `Meteora API returned HTTP ${res.status} for ${url}. Pool discovery disabled for this cycle.`,
                  url,
                  status: res.status,
                }),
              );
            }
            const parsed: JsonValue = yield* Effect.tryPromise({
              // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              try: () => res.json().then((body) => body as JsonValue),
              catch: (cause) =>
                new DiscoverPoolsError({
                  message: `Invalid JSON from ${url}: ${String(cause)}`,
                  url,
                  cause,
                }),
            });
            const discovery = yield* parseDiscoveryResponse(parsed, url, requestedPage, pageSize);
            if (requestedPage !== null) {
              recurringDiscoveryPageCount = Math.max(discovery.pages, 1);
            }
            return discovery.pools
              .filter((p) => p.tvlUsd >= config.discoveryMinTvlUsd)
              .slice(0, 50);
          }),

        // Market-scan universe refresh: the top-N pages of the TVL-ranked
        // universe in one call (no rotating-page semantics, no 50-row slice),
        // with the Data API's token-safety metadata attached for the market
        // gate. Never fails: any page/network/parse problem logs a warning and
        // yields [] so the scan falls back to its last ranked set.
        discoverPoolsTopPages: (pages, pageSize, minTvlUsd) =>
          Effect.gen(function* () {
            const baseUrl = config.meteoraPoolsUrl || DEFAULT_METEORA_POOLS_URL;
            const operatorFilterBy = configuredOperatorFilterBy(config.meteoraPoolsUrl);
            const pageCount = Math.min(Math.max(Math.floor(pages), 1), 10);
            // BR1: caller derives page size from the active-set size (or an
            // explicit env override). Absent (legacy callers/tests) keeps the
            // historical 1000.
            const effectivePageSize =
              pageSize !== undefined && pageSize > 0 ? Math.max(1, Math.floor(pageSize)) : 1000;
            const effectiveMinTvlUsd = resolveDiscoveryMinTvl(
              minTvlUsd,
              config.marketScanMinTvlUsd,
            );
            // Dual-axis fetch: TVL-sorted pages alone miss every fee-hot
            // pool below the ~3000th TVL rank (much of the profitable
            // 100-500k band); fee-sorted pages alone fill the slots with
            // micro-TVL pools the gate then rejects. The default `tvl`
            // sort now fetches BOTH axes (deduped by address below); an
            // explicit `fee` sort keeps the operator's single-axis choice.
            const sorts = marketScanUniverseSorts(
              config.marketScanUniverseSort,
              config.marketScanUniverseCreatedAxis !== false,
            );
            const fetchPage = (
              page: number,
              sort: "tvl" | "fee" | "created",
            ): Effect.Effect<ReadonlyArray<DiscoveredPool>, Error> =>
              Effect.gen(function* () {
                const url = buildMarketScanPageUrl(
                  baseUrl,
                  page,
                  sort,
                  effectivePageSize,
                  effectiveMinTvlUsd,
                );
                if (url === null) return [];
                const res = yield* fetchDiscoveryWithFilterFallback(
                  url.toString(),
                  15_000,
                  "Market scan",
                  operatorFilterBy,
                );
                if (!res.ok) {
                  logger.warn("Market scan: page fetch non-OK", {
                    page,
                    sort,
                    status: res.status,
                  });
                  return [];
                }
                const parsed: JsonValue = yield* Effect.tryPromise({
                  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                  try: () => res.json().then((body) => body as JsonValue),
                  // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
                  catch: (cause) => cause as Error,
                });
                if (!isPoolsEnvelope(parsed)) return [];
                const valid = parsed.data.filter(isValidPoolState);
                // No launchpad ban: gates adjudicate (see parseDiscoveryResponse).
                return valid.map(toDiscoveredPool);
              }).pipe(
                // Per-page failure isolation: a network error, timeout, or parse
                // failure on ONE page must not discard the pages that succeeded —
                // log a warning and yield [] for that page only.
                Effect.catch((cause) => {
                  logger.warn("Market scan: page fetch failed", {
                    page,
                    sort,
                    error: underlyingErrorMessage(cause),
                  });
                  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                  return Effect.succeed([] as ReadonlyArray<DiscoveredPool>);
                }),
              );
            // Creation axis (AX-X): ONE newest-first page per refresh — the
            // tvl/fee axes only surface pools after they rank, hours after
            // creation; the created axis is how <1h-old pools enter the
            // fetched universe at all. Single page: page 1 at the derived
            // page size covers the newest creations since the last refresh.
            const pageRequests: ReadonlyArray<{
              page: number;
              sort: "tvl" | "fee" | "created";
            }> = sorts.flatMap(
              (sort): ReadonlyArray<{ page: number; sort: "tvl" | "fee" | "created" }> =>
                sort === "created"
                  ? [{ page: 1, sort }]
                  : Array.from({ length: pageCount }, (_, i) => ({ page: i + 1, sort })),
            );
            const pagesResult = yield* Effect.all(
              pageRequests.map(({ page, sort }) => fetchPage(page, sort)),
              { concurrency: 3 },
            ).pipe(
              // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              Effect.catch(() =>
                Effect.succeed([] as ReadonlyArray<ReadonlyArray<DiscoveredPool>>),
              ),
            );
            const byAddress = new Map<string, DiscoveredPool>();
            for (const page of pagesResult) {
              for (const pool of page) {
                if (!byAddress.has(pool.address)) byAddress.set(pool.address, pool);
              }
            }
            const merged = [...byAddress.values()];
            if (merged.length > 0) {
              logger.info("Market scan: universe refresh complete", {
                pages: pageCount,
                pageSize: effectivePageSize,
                minTvlUsd: effectiveMinTvlUsd ?? null,
                sorts: sorts.join("+"),
                pools: merged.length,
              });
            }
            return merged;
          }),

        // Launch-mode radar: the top fee-yield pools (24h fee/TVL ratio desc)
        // in ONE page, with the Data API's token-safety metadata attached for
        // the launch gate. Never fails: any network/parse problem logs a
        // warning and yields [] — the radar keeps its last ranked snapshot.
        discoverHotPools: (candidateLimit) =>
          Effect.gen(function* () {
            const baseUrl =
              config.meteoraPoolsUrl ||
              "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=fee_tvl_ratio_24h:desc";
            const operatorFilterBy = configuredOperatorFilterBy(config.meteoraPoolsUrl);
            const url = buildLaunchHotPoolsUrl(baseUrl, candidateLimit, config);
            if (url === null) {
              // A malformed METEORA_POOLS_URL must fail open, not become a
              // sync defect that escapes the fail-open catch below.
              logger.warn("Launch radar: malformed pools URL", { url: baseUrl });
              return [];
            }
            const res = yield* fetchDiscoveryWithFilterFallback(
              url.toString(),
              15_000,
              "Launch radar",
              operatorFilterBy,
            );
            if (!res.ok) {
              logger.warn("Launch radar: hot-pool fetch non-OK", { status: res.status });
              return [];
            }
            const parsed: JsonValue = yield* Effect.tryPromise({
              // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              try: () => res.json().then((body) => body as JsonValue),
              // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
              catch: (cause) => cause as Error,
            });
            if (!isPoolsEnvelope(parsed)) return [];
            const valid = parsed.data.filter(isValidPoolState);
            // No launchpad ban: the launch gate (age/TVL/1h flow/token
            // safety) is the adjudicator for young hot pools.
            return valid.map(toDiscoveredPool);
          }).pipe(
            Effect.catch((cause) => {
              logger.warn("Launch radar: hot-pool fetch failed", {
                error: underlyingErrorMessage(cause),
              });
              // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              return Effect.succeed([] as ReadonlyArray<DiscoveredPool>);
            }),
          ),

        quoteSwapUSDCForToken: (outputMint: string, amountAtomic: bigint) =>
          quoteSwapUSDCForToken(outputMint, amountAtomic).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `quoteSwapUSDCForToken failed: ${String(err)}`,
                  cause: err,
                }),
              ),
            ),
          ),

        quoteSwap,
        prepareSwap,
        simulateSwap,
        submitSwap,
        getSwapStatus,
        getConfirmedSwapOutput: (signature) =>
          getConfirmedSwapOutput(signature).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `getConfirmedSwapOutput failed: ${String(err)}`,
                  cause: err,
                }),
              ),
            ),
          ),
        getConfirmedSwapFee: (signature) =>
          getConfirmedSwapFee(signature).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `getConfirmedSwapFee failed: ${String(err)}`,
                  cause: err,
                }),
              ),
            ),
          ),

        swapUSDCForToken: (outputMint: string, amountAtomic: bigint, quoteData?: JsonValue) =>
          swapUSDCForToken(outputMint, amountAtomic, quoteData).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `swapUSDCForToken failed: ${String(err)}`,
                  cause: err,
                }),
              ),
            ),
          ),

        swapToken: (
          inputMint: string,
          outputMint: string,
          amountAtomic: bigint,
          quoteData?: JsonValue,
        ) =>
          swapToken(inputMint, outputMint, amountAtomic, quoteData).pipe(
            Effect.catch((err) =>
              Effect.fail(
                new AdapterError({
                  message: `swapToken failed: ${String(err)}`,
                  cause: err,
                }),
              ),
            ),
          ),

        swapUSDCForSOL: (minSolThreshold = 0.05, swapAmountUSDC = 1.0) =>
          Effect.gen(function* () {
            const activeWallet = wallet;
            if (!activeWallet) return;

            const lamports = yield* readNativeSolBalance();
            const solBalance = Number(lamports) / 1e9;

            if (solBalance >= minSolThreshold) return;

            logger.info("Low SOL balance — swapping USDC → SOL for gas", {
              solBalance: solBalance.toFixed(4),
              minThreshold: minSolThreshold,
              swapAmountUSDC,
            });

            yield* swapUSDCForToken(SOL_MINT, BigInt(Math.round(swapAmountUSDC * 1e6))).pipe(
              Effect.tap((sig) =>
                Effect.sync(() => {
                  if (sig) {
                    logger.info("Swapped USDC → SOL for gas", {
                      tx: sig,
                      amountUSDC: swapAmountUSDC,
                    });
                  }
                }),
              ),
              Effect.catch((err) =>
                Effect.sync(() => logger.warn("USDC → SOL swap failed (non-fatal):", String(err))),
              ),
            );
          }).pipe(Effect.catch(() => Effect.void)),
      };

      return api;
    }),
  );

export const AdapterLive = makeAdapterLive();
