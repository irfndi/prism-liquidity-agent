/**
 * Venue capability registry (milestone 0 of
 * docs/plan/2026-12-15-multi-venue-expansion.md).
 *
 * Pure, network-free metadata for the Solana LP venues Prism plans to support.
 * This is the fail-closed source of venue identity: callers that need
 * DLMM-only semantics (bins, atomic rebalance, claimable fees) must branch on
 * these capabilities instead of assuming every pool is Meteora DLMM. Unknown
 * program IDs resolve to null and must never default to DLMM.
 *
 * Program IDs are copied from the venues' official documentation (Raydium
 * `reference/program-addresses`, Orca protocol constants, Meteora DAMM v2 SDK
 * and deployments); cross-check them against the official docs before any
 * live transaction work.
 */
import { VENUE_REGISTRY } from "./venues/registry.js";

export type VenueId =
  | "meteora-dlmm"
  | "meteora-dlmm-pro"
  | "meteora-damm-v2"
  | "raydium-amm-v4"
  | "raydium-cpmm"
  | "raydium-clmm"
  | "orca-whirlpool";

export type VenuePricingModel = "bins" | "concentrated-ticks" | "constant-product";

export type VenuePositionModel = "position-account" | "position-nft" | "fungible-lp";

/**
 * `claimable-fees`: fee income accrues separately from principal and must be
 * claimed/swept explicitly (DLMM, tick venues, DAMM v2).
 * `embedded-in-lp`: pool fees accrue inside reserves / LP token redemption
 * value; there is no per-position claim, so adding fee claims on top of the
 * LP mark would double count (Raydium AMM v4 and CPMM).
 */
export type VenueFeeAccounting = "claimable-fees" | "embedded-in-lp";

/**
 * `meteora-datapi`: the Meteora Data API supplies measured fees plus safety
 * metadata (`is_blacklisted`, verified/freeze flags).
 * `onchain-and-token-risk-only`: no Meteora Data API safety payload exists;
 * safety must come from on-chain mint authorities, blacklist checks and the
 * token-risk overlay — missing API metadata is unknown, never "clean".
 */
export type VenueSafetySource = "meteora-datapi" | "onchain-and-token-risk-only";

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

const METEORA_DLMM: VenueCapabilities = {
  id: "meteora-dlmm",
  label: VENUE_REGISTRY["meteora-dlmm"].displayName,
  programId: VENUE_REGISTRY["meteora-dlmm"].programId,
  pricingModel: "bins",
  positionModel: "position-account",
  feeAccounting: "claimable-fees",
  ranged: true,
  atomicRebalance: true,
  supportsLockOrVesting: true,
  hasClaimableRewards: true,
  hasBinUtilization: true,
  safetySource: "meteora-datapi",
};

const METEORA_DLMM_PRO: VenueCapabilities = {
  id: "meteora-dlmm-pro",
  label: "Meteora DLMM Pro",
  programId: "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n",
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
};

const RAYDIUM_AMM_V4: VenueCapabilities = {
  id: "raydium-amm-v4",
  label: "Raydium AMM v4",
  programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
  pricingModel: "constant-product",
  positionModel: "fungible-lp",
  feeAccounting: "embedded-in-lp",
  ranged: false,
  atomicRebalance: false,
  supportsLockOrVesting: false,
  hasClaimableRewards: false,
  hasBinUtilization: false,
  safetySource: "onchain-and-token-risk-only",
};

const RAYDIUM_CPMM: VenueCapabilities = {
  id: "raydium-cpmm",
  label: "Raydium CPMM",
  programId: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
  pricingModel: "constant-product",
  positionModel: "fungible-lp",
  feeAccounting: "embedded-in-lp",
  ranged: false,
  atomicRebalance: false,
  supportsLockOrVesting: false,
  hasClaimableRewards: false,
  hasBinUtilization: false,
  safetySource: "onchain-and-token-risk-only",
};

const RAYDIUM_CLMM: VenueCapabilities = {
  id: "raydium-clmm",
  label: VENUE_REGISTRY["raydium-clmm"].displayName,
  programId: VENUE_REGISTRY["raydium-clmm"].programId,
  pricingModel: "concentrated-ticks",
  positionModel: "position-nft",
  feeAccounting: "claimable-fees",
  ranged: true,
  atomicRebalance: false,
  supportsLockOrVesting: false,
  hasClaimableRewards: true,
  hasBinUtilization: false,
  safetySource: "onchain-and-token-risk-only",
};

const ORCA_WHIRLPOOL: VenueCapabilities = {
  id: "orca-whirlpool",
  label: VENUE_REGISTRY["orca-whirlpool"].displayName,
  programId: VENUE_REGISTRY["orca-whirlpool"].programId,
  pricingModel: "concentrated-ticks",
  positionModel: "position-nft",
  feeAccounting: "claimable-fees",
  ranged: true,
  atomicRebalance: false,
  supportsLockOrVesting: true,
  hasClaimableRewards: true,
  hasBinUtilization: false,
  safetySource: "onchain-and-token-risk-only",
};

const METEORA_DAMM_V2: VenueCapabilities = {
  id: "meteora-damm-v2",
  label: VENUE_REGISTRY["meteora-damm-v2"].displayName,
  programId: VENUE_REGISTRY["meteora-damm-v2"].programId,
  pricingModel: "constant-product",
  positionModel: "position-nft",
  feeAccounting: "claimable-fees",
  ranged: false,
  atomicRebalance: false,
  supportsLockOrVesting: true,
  hasClaimableRewards: true,
  hasBinUtilization: false,
  safetySource: "onchain-and-token-risk-only",
};

/** All supported venues, in plan order (first ranged wedges, then passive LP). */
export const VENUE_CAPABILITIES: ReadonlyArray<VenueCapabilities> = [
  METEORA_DLMM,
  METEORA_DLMM_PRO,
  RAYDIUM_AMM_V4,
  RAYDIUM_CPMM,
  RAYDIUM_CLMM,
  ORCA_WHIRLPOOL,
  METEORA_DAMM_V2,
];

const BY_ID: Readonly<Record<VenueId, VenueCapabilities>> = {
  "meteora-dlmm": METEORA_DLMM,
  "meteora-dlmm-pro": METEORA_DLMM_PRO,
  "raydium-amm-v4": RAYDIUM_AMM_V4,
  "raydium-cpmm": RAYDIUM_CPMM,
  "raydium-clmm": RAYDIUM_CLMM,
  "orca-whirlpool": ORCA_WHIRLPOOL,
  "meteora-damm-v2": METEORA_DAMM_V2,
};

const BY_PROGRAM_ID: ReadonlyMap<string, VenueCapabilities> = new Map(
  VENUE_CAPABILITIES.map((venue) => [venue.programId, venue]),
);

/** Capability record for a known venue id. */
export function venueById(id: VenueId): VenueCapabilities {
  return BY_ID[id];
}

/**
 * Resolve an on-chain program ID to its venue capabilities. Unknown program
 * IDs return null — callers must fail closed rather than assume DLMM.
 */
export function venueByProgramId(programId: string): VenueCapabilities | null {
  return BY_PROGRAM_ID.get(programId) ?? null;
}
