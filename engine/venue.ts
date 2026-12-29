/**
 * Venue descriptor registry — the single source of truth for venue identity.
 *
 * One entry per LP venue carries its chain, program ID (or chain-seam venue
 * identifier for an EVM venue), pool kind,
 * capability flags, execution-mode spec and quoting entry point. Legacy
 * capability/spec readers (`VENUE_CAPABILITIES`, `venueById`,
 * `venueByProgramId`, `VENUE_REGISTRY`, `getVenueSpec`, `listVenues`) are
 * thin projections over this table, so adding a venue is one entry.
 *
 * This is the fail-closed source of venue identity: callers that need
 * DLMM-only semantics (bins, atomic rebalance, claimable fees) must branch on
 * these capabilities instead of assuming every pool is Meteora DLMM. Unknown
 * program IDs resolve to null and must never default to DLMM.
 *
 * Program IDs are copied from the venues' official documentation (Raydium
 * `reference/program-addresses`, Orca protocol constants, Meteora DAMM v2 SDK
 * and deployments); cross-check them against the official docs before any
 * live transaction work.
 *
 * Non-Meteora-DLMM execution venues are `paper-only` by construction.
 * `isLiveExecutionSupported` and `assertVenueExecutionMode` fail closed so
 * enabling live execution on a paper-only venue is impossible without an
 * explicit descriptor change.
 */
import * as Effect from "effect/Effect";

export type VenueId =
  | "meteora-dlmm"
  | "meteora-dlmm-pro"
  | "meteora-damm-v2"
  | "raydium-amm-v4"
  | "raydium-cpmm"
  | "raydium-clmm"
  | "orca-whirlpool"
  | "robinhood-evm";

export type VenueChainId = "solana" | "robinhood";

/** Swap/quote entry point used for this venue's swap legs. */
type VenueQuotingEntryPoint = "jupiter" | "evm";

/**
 * Minimal structural swap-quote seam a venue quotes through. `AdapterApi`'s
 * `SwapQuote` satisfies it; it is declared here so the descriptor stays
 * importable without depending on the adapter contract graph.
 */
export interface VenueSwapRequest {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountAtomic: bigint;
  readonly slippageBps: number;
  readonly forMeasurementOnly?: boolean;
  /** Bounded post-close exit settlement unwind ceiling (bps); see SwapRequest. */
  readonly exitSettlementMaxImpactBps?: number | undefined;
}

export interface VenueSwapQuote {
  readonly request: VenueSwapRequest;
  readonly outAmountAtomic: bigint;
  readonly minimumOutAmountAtomic: bigint;
  readonly priceImpactBps: number;
  readonly quotedAt: number;
  readonly route: ReadonlyArray<{
    readonly inputMint: string;
    readonly outputMint: string;
  }>;
  readonly rawQuote: unknown;
}

type VenueQuoteDirection = "enter" | "exit";

interface VenueQuoteDeps<S extends VenueSwapQuote = VenueSwapQuote> {
  readonly quoteSwap: (request: VenueSwapRequest) => Effect.Effect<S, Error, never>;
}

export interface VenueQuoteRequest {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputAmountAtomic: bigint;
  readonly inputDecimals: number;
  readonly outputDecimals: number;
  readonly inputPriceUsd: number | null;
  readonly outputPriceUsd: number | null;
  readonly slippageBps: number;
  readonly forMeasurementOnly?: boolean | undefined;
}

/**
 * Exit-quote request. The bounded post-close exit settlement unwind ceiling
 * (`exitSettlementMaxImpactBps`) exists ONLY on exit quotes: `quoteEnter`
 * accepts `VenueQuoteRequest` and cannot carry the field at the type level.
 */
export interface VenueExitQuoteRequest extends VenueQuoteRequest {
  /** Bounded post-close exit settlement unwind ceiling (bps); forwarded only on settlement unwinds. */
  readonly exitSettlementMaxImpactBps?: number | undefined;
}

/** Normalized quote result consumed by the impact/shortfall guards. */
export interface VenueQuote<S extends VenueSwapQuote = VenueSwapQuote> {
  readonly venue: VenueId;
  readonly chainId: VenueChainId;
  readonly direction: VenueQuoteDirection;
  readonly quotingEntryPoint: VenueQuotingEntryPoint;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputAmountAtomic: bigint;
  readonly outputAmountAtomic: bigint;
  readonly inputDecimals: number;
  readonly outputDecimals: number;
  readonly inputPriceUsd: number | null;
  readonly outputPriceUsd: number | null;
  /** Input leg value at its spot price (null when unpriceable). */
  readonly spotValueUsd: number | null;
  /** Output leg value at its spot price (null when unpriceable). */
  readonly quotedOutputUsd: number | null;
  /** Derived `1 - quoted/spot`, or null when either side is unpriceable. */
  readonly impactPct: number | null;
  readonly forMeasurementOnly: boolean;
  /** The underlying venue swap quote (for prepare/simulate/submit). */
  readonly swap: S;
}

/** Venue-level quoting entry points carried by every descriptor. */
interface VenueQuoting {
  quoteEnter<S extends VenueSwapQuote>(
    deps: VenueQuoteDeps<S>,
    request: VenueQuoteRequest,
  ): Effect.Effect<VenueQuote<S>, Error>;
  quoteExit<S extends VenueSwapQuote>(
    deps: VenueQuoteDeps<S>,
    request: VenueExitQuoteRequest,
  ): Effect.Effect<VenueQuote<S>, Error>;
}

function atomicUsdValue(
  amountAtomic: bigint,
  decimals: number,
  priceUsd: number | null,
): number | null {
  if (priceUsd === null || !Number.isFinite(priceUsd) || priceUsd < 0) return null;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 24) return null;
  if (amountAtomic < 0n) return null;
  const usd = (Number(amountAtomic) / 10 ** decimals) * priceUsd;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

function quoteImpactPct(
  quotedOutputUsd: number | null,
  spotValueUsd: number | null,
): number | null {
  if (quotedOutputUsd === null || !Number.isFinite(quotedOutputUsd) || quotedOutputUsd < 0) {
    return null;
  }
  if (spotValueUsd === null || !Number.isFinite(spotValueUsd) || spotValueUsd <= 0) return null;
  return 1 - quotedOutputUsd / spotValueUsd;
}

function buildVenueQuote<S extends VenueSwapQuote>(
  identity: Pick<VenueDescriptor, "id" | "chainId" | "quotingEntryPoint">,
  direction: VenueQuoteDirection,
  deps: VenueQuoteDeps<S>,
  request: VenueQuoteRequest,
  exitSettlementMaxImpactBps?: number | undefined,
): Effect.Effect<VenueQuote<S>, Error> {
  const swapRequest: VenueSwapRequest = {
    inputMint: request.inputMint,
    outputMint: request.outputMint,
    amountAtomic: request.inputAmountAtomic,
    slippageBps: request.slippageBps,
    ...(request.forMeasurementOnly === undefined
      ? undefined
      : { forMeasurementOnly: request.forMeasurementOnly }),
    ...(exitSettlementMaxImpactBps === undefined ? undefined : { exitSettlementMaxImpactBps }),
  };
  return Effect.map(deps.quoteSwap(swapRequest), (swap) => {
    const spotValueUsd = atomicUsdValue(
      request.inputAmountAtomic,
      request.inputDecimals,
      request.inputPriceUsd,
    );
    const quotedOutputUsd = atomicUsdValue(
      swap.outAmountAtomic,
      request.outputDecimals,
      request.outputPriceUsd,
    );
    return {
      venue: identity.id,
      chainId: identity.chainId,
      direction,
      quotingEntryPoint: identity.quotingEntryPoint,
      inputMint: request.inputMint,
      outputMint: request.outputMint,
      inputAmountAtomic: request.inputAmountAtomic,
      outputAmountAtomic: swap.outAmountAtomic,
      inputDecimals: request.inputDecimals,
      outputDecimals: request.outputDecimals,
      inputPriceUsd: request.inputPriceUsd,
      outputPriceUsd: request.outputPriceUsd,
      spotValueUsd,
      quotedOutputUsd,
      impactPct: quoteImpactPct(quotedOutputUsd, spotValueUsd),
      forMeasurementOnly: request.forMeasurementOnly === true,
      swap,
    };
  });
}

function makeVenueQuoting(
  identity: Pick<VenueDescriptor, "id" | "chainId" | "quotingEntryPoint">,
): VenueQuoting {
  return {
    quoteEnter: (deps, request) => buildVenueQuote(identity, "enter", deps, request),
    quoteExit: (deps, request) =>
      buildVenueQuote(identity, "exit", deps, request, request.exitSettlementMaxImpactBps),
  };
}

type VenuePricingModel = "bins" | "concentrated-ticks" | "constant-product";

type VenuePositionModel = "position-account" | "position-nft" | "fungible-lp";

/**
 * `claimable-fees`: fee income accrues separately from principal and must be
 * claimed/swept explicitly (DLMM, tick venues, DAMM v2).
 * `embedded-in-lp`: pool fees accrue inside reserves / LP token redemption
 * value; there is no per-position claim, so adding fee claims on top of the
 * LP mark would double count (Raydium AMM v4 and CPMM).
 */
type VenueFeeAccounting = "claimable-fees" | "embedded-in-lp";

/**
 * `meteora-datapi`: the Meteora Data API supplies measured fees plus safety
 * metadata (`is_blacklisted`, verified/freeze flags).
 * `onchain-and-token-risk-only`: no Meteora Data API safety payload exists;
 * safety must come from on-chain mint authorities, blacklist checks and the
 * token-risk overlay — missing API metadata is unknown, never "clean".
 */
type VenueSafetySource = "meteora-datapi" | "onchain-and-token-risk-only";

type VenueLiquidityModel = "dlmm-bins" | "clmm-ticks" | "cpmm-dynamic" | "constant-product";

type VenueExecutionMode = "live-and-paper" | "paper-only";

type VenueFeeClaimModel = "claimable-fees" | "embedded-in-lp";

type VenueDataSource =
  | "meteora-datapi"
  | "damm-v2-datapi"
  | "dlmm-pro-api"
  | "raydium-api-v3"
  | "orca-api-v2"
  | "dexscreener"
  | "geckoterminal"
  | "solana-rpc"
  | "jupiter";

export interface VenueCapabilities {
  readonly id: VenueId;
  readonly label: string;
  readonly programId: string;
  readonly pricingModel: VenuePricingModel;
  readonly positionModel: VenuePositionModel;
  readonly feeAccounting: VenueFeeAccounting;
  /** True when liquidity sits in a selectable price range (bins or ticks). */
  readonly ranged: boolean;
  /** True only when the venue preserves position identity across a rebalance. */
  readonly atomicRebalance: boolean;
  /**
   * True when the venue can carry locks/vesting that block full withdrawal
   * (DLMM timelocks, Whirlpool lock_position, DAMM v2 vesting). This is venue
   * capability — each position's current lock state must be read separately.
   */
  readonly supportsLockOrVesting: boolean;
  /** True when rewards are claimable from the position itself (not a farm). */
  readonly hasClaimableRewards: boolean;
  /** True only when bin-utilization metrics are meaningful for this venue. */
  readonly hasBinUtilization: boolean;
  readonly safetySource: VenueSafetySource;
}

/** Execution-mode spec for venues that run in the paper/live registry. */
interface VenueExecutionSpec {
  readonly executionMode: VenueExecutionMode;
  readonly supportsLiveExecution: boolean;
  readonly supportsPaperExecution: boolean;
  readonly supportsShadowRecording: boolean;
  readonly supportsBinSlices: boolean;
  readonly supportsActiveTickFeeEstimate: boolean;
  readonly supportsAutoCompound: boolean;
  readonly maxBinsOrTicksPerPosition: number;
  readonly defaultMinRangeHalfWidthPct: number;
  readonly feeClaimModel: VenueFeeClaimModel;
  readonly dataSources: ReadonlyArray<VenueDataSource>;
}

/**
 * One venue, one entry: identity (id, chain, program), pool kind, capability
 * semantics, quoting entry point and execution spec. Capability-only venues
 * (Raydium AMM v4, Raydium CPMM) carry `execution: null`.
 */
export interface VenueDescriptor extends VenueCapabilities, VenueQuoting {
  readonly chainId: VenueChainId;
  readonly poolKind: VenueLiquidityModel;
  readonly quotingEntryPoint: VenueQuotingEntryPoint;
  readonly execution: VenueExecutionSpec | null;
}

/** Legacy execution-registry view shape (projected from the descriptor). */
export interface VenueCapabilitySpec extends VenueExecutionSpec {
  readonly id: VenueId;
  readonly displayName: string;
  readonly programId: string;
  readonly liquidityModel: VenueLiquidityModel;
}

/** Bump when a capability/execution-mode change alters consumer semantics. */
export const VENUE_REGISTRY_VERSION = 1 as const;

type VenueDescriptorBase = Omit<VenueDescriptor, keyof VenueQuoting>;

const BASE_VENUE_DESCRIPTORS: ReadonlyArray<VenueDescriptorBase> = [
  {
    id: "meteora-dlmm",
    label: "Meteora DLMM",
    chainId: "solana",
    programId: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    poolKind: "dlmm-bins",
    quotingEntryPoint: "jupiter",
    pricingModel: "bins",
    positionModel: "position-account",
    feeAccounting: "claimable-fees",
    ranged: true,
    atomicRebalance: true,
    supportsLockOrVesting: true,
    hasClaimableRewards: true,
    hasBinUtilization: true,
    safetySource: "meteora-datapi",
    execution: {
      executionMode: "live-and-paper",
      supportsLiveExecution: true,
      supportsPaperExecution: true,
      supportsShadowRecording: true,
      supportsBinSlices: true,
      supportsActiveTickFeeEstimate: false,
      supportsAutoCompound: true,
      // MAX_SINGLE_POSITION_WIDTH_BINS (engine/strategy-service.ts) caps width.
      maxBinsOrTicksPerPosition: 70,
      // MIN_RANGE_HALF_WIDTH_PCT default (5% price coverage).
      defaultMinRangeHalfWidthPct: 0.05,
      feeClaimModel: "claimable-fees",
      dataSources: ["meteora-datapi", "dexscreener", "geckoterminal", "solana-rpc", "jupiter"],
    },
  },
  {
    id: "meteora-dlmm-pro",
    label: "Meteora DLMM Pro",
    chainId: "solana",
    programId: "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n",
    poolKind: "clmm-ticks",
    quotingEntryPoint: "jupiter",
    pricingModel: "concentrated-ticks",
    positionModel: "position-nft",
    feeAccounting: "claimable-fees",
    ranged: true,
    // No atomic rebalance: repositioning is remove+add (composable in one tx,
    // but the SDK exposes no atomic path) — absence must mean unsupported.
    atomicRebalance: false,
    // Per-slot permanent/vesting locks exist and can block full withdrawal.
    supportsLockOrVesting: true,
    hasClaimableRewards: true,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
    execution: {
      // Deliberately paper-only. The opt-in live canary lane
      // (`DLMM_PRO_LIVE_ENABLED=true && !PAPER_TRADING`, Slice 4) bypasses this
      // registry by design and is never enabled here; promotion to a
      // live-and-paper registry entry is approval-gated (docs/dlmm-pro-live.md).
      executionMode: "paper-only",
      supportsLiveExecution: false,
      supportsPaperExecution: true,
      supportsShadowRecording: true,
      supportsBinSlices: false,
      supportsActiveTickFeeEstimate: true,
      supportsAutoCompound: false,
      // Multi-range NFT positions are bounded to 45 ranges on DLMM Pro.
      maxBinsOrTicksPerPosition: 45,
      // Matches DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT default (0.15).
      defaultMinRangeHalfWidthPct: 0.15,
      feeClaimModel: "claimable-fees",
      dataSources: ["dlmm-pro-api", "solana-rpc", "jupiter"],
    },
  },
  {
    id: "raydium-amm-v4",
    label: "Raydium AMM v4",
    chainId: "solana",
    programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
    poolKind: "constant-product",
    quotingEntryPoint: "jupiter",
    pricingModel: "constant-product",
    positionModel: "fungible-lp",
    feeAccounting: "embedded-in-lp",
    ranged: false,
    atomicRebalance: false,
    supportsLockOrVesting: false,
    hasClaimableRewards: false,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
    execution: null,
  },
  {
    id: "raydium-cpmm",
    label: "Raydium CPMM",
    chainId: "solana",
    programId: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
    poolKind: "constant-product",
    quotingEntryPoint: "jupiter",
    pricingModel: "constant-product",
    positionModel: "fungible-lp",
    feeAccounting: "embedded-in-lp",
    ranged: false,
    atomicRebalance: false,
    supportsLockOrVesting: false,
    hasClaimableRewards: false,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
    execution: null,
  },
  {
    id: "raydium-clmm",
    label: "Raydium CLMM",
    chainId: "solana",
    programId: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
    poolKind: "clmm-ticks",
    quotingEntryPoint: "jupiter",
    pricingModel: "concentrated-ticks",
    positionModel: "position-nft",
    feeAccounting: "claimable-fees",
    ranged: true,
    atomicRebalance: false,
    supportsLockOrVesting: false,
    hasClaimableRewards: true,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
    execution: {
      executionMode: "paper-only",
      supportsLiveExecution: false,
      supportsPaperExecution: true,
      supportsShadowRecording: true,
      supportsBinSlices: false,
      supportsActiveTickFeeEstimate: true,
      supportsAutoCompound: false,
      maxBinsOrTicksPerPosition: 6_000,
      // Matches RAYDIUM_PAPER_RANGE_HALF_WIDTH_PCT default (0.15).
      defaultMinRangeHalfWidthPct: 0.15,
      feeClaimModel: "claimable-fees",
      dataSources: ["raydium-api-v3", "dexscreener", "geckoterminal", "solana-rpc", "jupiter"],
    },
  },
  {
    id: "orca-whirlpool",
    label: "Orca Whirlpool",
    chainId: "solana",
    programId: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
    poolKind: "clmm-ticks",
    quotingEntryPoint: "jupiter",
    pricingModel: "concentrated-ticks",
    positionModel: "position-nft",
    feeAccounting: "claimable-fees",
    ranged: true,
    atomicRebalance: false,
    supportsLockOrVesting: true,
    hasClaimableRewards: true,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
    execution: {
      executionMode: "paper-only",
      supportsLiveExecution: false,
      supportsPaperExecution: true,
      supportsShadowRecording: true,
      supportsBinSlices: false,
      supportsActiveTickFeeEstimate: true,
      supportsAutoCompound: false,
      maxBinsOrTicksPerPosition: 6_000,
      // Matches ORCA_PAPER_RANGE_HALF_WIDTH_PCT default (0.15).
      defaultMinRangeHalfWidthPct: 0.15,
      feeClaimModel: "claimable-fees",
      dataSources: ["orca-api-v2", "dexscreener", "geckoterminal", "solana-rpc", "jupiter"],
    },
  },
  {
    id: "meteora-damm-v2",
    label: "Meteora DAMM v2",
    chainId: "solana",
    programId: "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG",
    poolKind: "cpmm-dynamic",
    quotingEntryPoint: "jupiter",
    pricingModel: "constant-product",
    positionModel: "position-nft",
    feeAccounting: "claimable-fees",
    ranged: false,
    atomicRebalance: false,
    supportsLockOrVesting: true,
    hasClaimableRewards: true,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
    execution: {
      executionMode: "paper-only",
      supportsLiveExecution: false,
      supportsPaperExecution: true,
      supportsShadowRecording: true,
      supportsBinSlices: false,
      supportsActiveTickFeeEstimate: false,
      supportsAutoCompound: false,
      // Full-range dynamic CP: there is no ranged bin/tick position bound.
      maxBinsOrTicksPerPosition: 0,
      defaultMinRangeHalfWidthPct: 0,
      feeClaimModel: "claimable-fees",
      dataSources: ["damm-v2-datapi", "meteora-datapi", "dexscreener", "solana-rpc", "jupiter"],
    },
  },
  {
    id: "robinhood-evm",
    label: "Robinhood Chain EVM",
    chainId: "robinhood",
    // EVM pools are addressed by contract address, not a Solana program id.
    // The field carries the read-only chain-seam venue identifier so the
    // descriptor lookup stays total; EVM routing never resolves by program id.
    programId: "robinhood-evm",
    poolKind: "clmm-ticks",
    quotingEntryPoint: "evm",
    pricingModel: "concentrated-ticks",
    positionModel: "position-nft",
    feeAccounting: "claimable-fees",
    ranged: true,
    atomicRebalance: false,
    supportsLockOrVesting: false,
    hasClaimableRewards: false,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
    execution: null,
  },
];

const VENUE_DESCRIPTORS: ReadonlyArray<VenueDescriptor> = BASE_VENUE_DESCRIPTORS.map((base) => ({
  ...base,
  ...makeVenueQuoting(base),
}));

/** All supported venues, in plan order (first ranged wedges, then passive LP). */
export const VENUE_CAPABILITIES: ReadonlyArray<VenueCapabilities> = VENUE_DESCRIPTORS;

const BY_ID: Readonly<Record<VenueId, VenueDescriptor>> = {
  "meteora-dlmm": VENUE_DESCRIPTORS[0]!,
  "meteora-dlmm-pro": VENUE_DESCRIPTORS[1]!,
  "raydium-amm-v4": VENUE_DESCRIPTORS[2]!,
  "raydium-cpmm": VENUE_DESCRIPTORS[3]!,
  "raydium-clmm": VENUE_DESCRIPTORS[4]!,
  "orca-whirlpool": VENUE_DESCRIPTORS[5]!,
  "meteora-damm-v2": VENUE_DESCRIPTORS[6]!,
  "robinhood-evm": VENUE_DESCRIPTORS[7]!,
};

const BY_PROGRAM_ID: ReadonlyMap<string, VenueDescriptor> = new Map(
  VENUE_DESCRIPTORS.map((venue) => [venue.programId, venue]),
);

/** Full descriptor for a known venue id. */
export function venueById(id: VenueId): VenueDescriptor {
  return BY_ID[id];
}

/**
 * Resolve an on-chain program ID to its venue descriptor. Unknown program IDs
 * return null — callers must fail closed rather than assume DLMM.
 */
export function venueByProgramId(programId: string): VenueDescriptor | null {
  return BY_PROGRAM_ID.get(programId) ?? null;
}

/** Venues participating in the paper/live execution registry, in order. */
export const VENUE_IDS = [
  "meteora-dlmm",
  "meteora-dlmm-pro",
  "raydium-clmm",
  "orca-whirlpool",
  "meteora-damm-v2",
] as const;

type VenueRegistryId = (typeof VENUE_IDS)[number];

function toRegistrySpec(
  descriptor: VenueDescriptor,
  execution: VenueExecutionSpec,
): VenueCapabilitySpec {
  return {
    id: descriptor.id,
    displayName: descriptor.label,
    programId: descriptor.programId,
    liquidityModel: descriptor.poolKind,
    ...execution,
  };
}

const VENUE_REGISTRY_RECORD: Readonly<Record<VenueRegistryId, VenueCapabilitySpec>> = {
  "meteora-dlmm": toRegistrySpec(BY_ID["meteora-dlmm"], BY_ID["meteora-dlmm"].execution!),
  "meteora-dlmm-pro": toRegistrySpec(
    BY_ID["meteora-dlmm-pro"],
    BY_ID["meteora-dlmm-pro"].execution!,
  ),
  "raydium-clmm": toRegistrySpec(BY_ID["raydium-clmm"], BY_ID["raydium-clmm"].execution!),
  "orca-whirlpool": toRegistrySpec(BY_ID["orca-whirlpool"], BY_ID["orca-whirlpool"].execution!),
  "meteora-damm-v2": toRegistrySpec(BY_ID["meteora-damm-v2"], BY_ID["meteora-damm-v2"].execution!),
};

/** Legacy execution-registry view (projected from the venue descriptors). */
export const VENUE_REGISTRY: Readonly<Record<VenueRegistryId, VenueCapabilitySpec>> =
  VENUE_REGISTRY_RECORD;

const VENUE_BY_ID: ReadonlyMap<string, VenueCapabilitySpec> = new Map(
  VENUE_IDS.map((id) => [id, VENUE_REGISTRY_RECORD[id]]),
);

/**
 * Capability spec for a known registry venue id. Unknown runtime ids and
 * capability-only venues fail closed to null (never default to Meteora DLMM).
 */
export function getVenueSpec(id: string): VenueCapabilitySpec | null {
  return VENUE_BY_ID.get(id) ?? null;
}

/** All registered venue specs in stable registry order. */
export function listVenues(): ReadonlyArray<VenueCapabilitySpec> {
  return VENUE_IDS.map((id) => VENUE_REGISTRY_RECORD[id]);
}

/**
 * Fail-closed live-execution guard. True only for a registered venue whose
 * execution mode is `live-and-paper` AND whose live capability is explicitly
 * true. Unknown ids and paper-only venues return false.
 */
export function isLiveExecutionSupported(id: string): boolean {
  const spec = getVenueSpec(id);
  return (
    spec !== null && spec.executionMode === "live-and-paper" && spec.supportsLiveExecution === true
  );
}

/**
 * Assert that `id` may run in the requested mode. Paper mode requires
 * `supportsPaperExecution`; live mode requires the fail-closed live gate
 * (paper-only venues always throw). Unknown venues and non-boolean modes
 * fail closed. Returns the spec on success.
 */
export function assertVenueExecutionMode(id: string, paperTrading: boolean): VenueCapabilitySpec {
  const spec = getVenueSpec(id);
  if (spec === null) {
    throw new Error(`[venue-registry] unknown venue id: ${String(id)}`);
  }
  if (paperTrading === true) {
    if (!spec.supportsPaperExecution) {
      throw new Error(`[venue-registry] ${spec.id} does not support paper execution`);
    }
    return spec;
  }
  if (paperTrading !== false) {
    throw new Error(
      `[venue-registry] ${spec.id} execution mode input must be a boolean (paperTrading)`,
    );
  }
  if (!isLiveExecutionSupported(spec.id)) {
    throw new Error(
      `[venue-registry] ${spec.id} is ${spec.executionMode}; live execution is disabled by construction`,
    );
  }
  return spec;
}
