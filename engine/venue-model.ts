/**
 * Venue-agnostic read models for the read-only inspection / paper seam.
 *
 * Nothing in this module is wired into the live execution loop yet. The
 * shapes keep unknown values explicitly null and keep the liquidity model
 * discriminated (`bins` | `ticks` | `constant-product` | `unknown`) so
 * non-DLMM pools never need synthetic bin fields.
 */
import type { VenueId } from "./venue.js";
import type { EnterEligibility, FeeSchedule } from "./pool-kind.js";

/**
 * Stats provenance for read-only venue snapshots. These tags are SEPARATE
 * from the engine's `StatsSource` (`datapi`/`geckoterminal`/`heuristic`):
 * nothing here is allowed to drive the existing DLMM measured-fee gates until
 * a venue's provenance is promoted with its own verification.
 */
type VenueStatsSource =
  | "meteora-datapi"
  | "raydium-api-v3"
  | "orca-api-v2"
  | "dlmm-pro-api"
  | "unknown";

export interface VenuePoolToken {
  readonly mint: string;
  /** Null when the source does not carry a symbol; never fabricated. */
  readonly symbol: string | null;
  /** Null when decimals were not observed; callers must not assume 9/6. */
  readonly decimals: number | null;
  /** Live-or-source USD price; null when unavailable. */
  readonly priceUsd: number | null;
}

export interface VenuePoolSafety {
  readonly blacklisted: boolean | null;
  readonly verifiedX: boolean | null;
  readonly verifiedY: boolean | null;
  readonly freezeDisabledX: boolean | null;
  readonly freezeDisabledY: boolean | null;
  readonly hasWarning: boolean | null;
}

export type VenueLiquidityState =
  | {
      readonly kind: "bins";
      readonly activeBinId: number;
      readonly binStep: number;
      readonly reservesKnown: boolean;
    }
  | {
      readonly kind: "ticks";
      readonly currentTick: number;
      readonly tickSpacing: number;
      /** Q64.64 sqrt price as a decimal string, when the source exposes it. */
      readonly sqrtPriceX64: string | null;
      /** Q64.96 sqrt price as a decimal string (EVM CLMM pools), when exposed. */
      readonly sqrtPriceX96?: string | null | undefined;
      /** Active in-range liquidity as a decimal string, when exposed. */
      readonly activeLiquidity: string | null;
      readonly feeTierPpm: number | null;
      readonly adaptiveFee: boolean | null;
    }
  | {
      readonly kind: "constant-product";
      readonly reserveXAtomic: string | null;
      readonly reserveYAtomic: string | null;
      /** Internal LP supply when the venue exposes it (CPMM lp_supply rule). */
      readonly lpSupplyAtomic: string | null;
      readonly feeBps: number | null;
      /** Opaque venue status (e.g. CPMM status bitmask), null when unknown. */
      readonly status: string | null;
      readonly locked: boolean | null;
    }
  | {
      readonly kind: "unknown";
      readonly reason: string;
    };

/**
 * Meteora DLMM Pro read-only facts not carried by the generic snapshot:
 * scheduled fee curve, activation/circuit-breaker access state, and the
 * fail-closed ENTER eligibility computed through `engine/pool-kind.ts`.
 * Every unknown stays explicitly null; nothing is defaulted.
 */
export interface DlmmProPoolDetails {
  /** tokenY per tokenX human price (source value or exact tick derivation). */
  readonly priceNative: number | null;
  readonly tickSpacing: number | null;
  /** Bps-normalized spacing (`spacingBpsForKind`); tick spacing for Pro. */
  readonly spacingBps: number | null;
  readonly feeSchedule: FeeSchedule | null;
  /** Scheduled LP fee percent at observation time; null when unknowable. */
  readonly feePctNow: number | null;
  /** Time-weighted avg scheduled fee pct over `holdHorizonMs` from now. */
  readonly expectedAverageFeePct: number | null;
  readonly holdHorizonMs: number;
  readonly activationTimeMs: number | null;
  readonly isActive: boolean | null;
  /** Per-action access switches (all three required before any ENTER). */
  readonly addLiquidityEnabled?: boolean | null | undefined;
  readonly removeLiquidityEnabled?: boolean | null | undefined;
  readonly swapEnabled?: boolean | null | undefined;
  readonly circuitBreakerTripped: boolean | null;
  readonly actionsDisabled: boolean | null;
  readonly poolEnterEligibility: EnterEligibility;
  readonly supportsNativeLimitOrders: boolean;
  /** Scheduled-average-fee 24h fees USD (fee% × real volume), null unknown. */
  readonly expectedFees24hUsd: number | null;
  /** Annualized fee APR pct from scheduled-average fees / TVL, null unknown. */
  readonly expectedFeeAprPct: number | null;
  /** Measured per-pool base fee percent; absent/undefined = unknown. */
  readonly baseFeePct?: number | null | undefined;
  /**
   * Provider fee-collection mode (`pool_config.collect_fee_mode`): `0`
   * OutputToken (each swap pays its fee in the output token) or `1` OnlyY.
   * Absent/undefined = unknown; never defaulted.
   */
  readonly collectFeeMode?: number | null | undefined;
  /** Raw windowed fee prints (`fees.{1h,4h,12h}`); absent/undefined = unmeasured. */
  readonly fees1hUsd?: number | null | undefined;
  readonly fees4hUsd?: number | null | undefined;
  readonly fees12hUsd?: number | null | undefined;
  /** Short-window volume prints (`volume.{30m,1h}` USD); absent/undefined = unmeasured. */
  readonly volume30mUsd?: number | null | undefined;
  readonly volume1hUsd?: number | null | undefined;
  /** Measured fee/TVL ratio prints (`fee_tvl_ratio.{30m,1h}`, percent). */
  readonly feeTvlRatio30mPct?: number | null | undefined;
  readonly feeTvlRatio1hPct?: number | null | undefined;
  /** Provider fee-scheduler flags (`pool_config.has_fee_scheduler` etc.). */
  readonly hasFeeScheduler?: boolean | null | undefined;
  readonly feeSchedulerActive?: boolean | null | undefined;
  /** Launchpad provenance (`launchpad`, e.g. pump.fun); null/empty = none. */
  readonly launchpad?: string | null | undefined;
  readonly poolCreatedAtMs: number | null;
}

/**
 * One normalized read-only pool observation. Token X/Y are the venue's own
 * primary ordering (token0/1, tokenA/B, mintA/B) — callers comparing venues
 * must normalize ordering explicitly, never assume SOL is always X.
 */
export interface VenuePoolSnapshot {
  readonly venue: VenueId;
  readonly poolAddress: string;
  readonly programId: string;
  readonly tokenX: VenuePoolToken;
  readonly tokenY: VenuePoolToken;
  readonly tvlUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly fees24hUsd: number | null;
  readonly aprPct: number | null;
  /** Real fee tier in parts-per-million when the source carries it. */
  readonly feeRatePpm: number | null;
  readonly statsSource: VenueStatsSource;
  /** Safety metadata; every field is null when the source does not carry it. */
  readonly safety: VenuePoolSafety;
  readonly liquidity: VenueLiquidityState;
  readonly warnings: ReadonlyArray<string>;
  readonly observedAt: number;
  /** Endpoint or on-chain source label for audit; never a secret. */
  readonly source: string;
  /** Meteora DLMM Pro details; absent for all other venues. */
  readonly dlmmPro?: DlmmProPoolDetails | undefined;
}

/** Venue-shaped position reference (proposed adapter contract). */
export type VenuePositionRef =
  | {
      readonly kind: "position-account";
      readonly venue: VenueId;
      readonly poolAddress: string;
      readonly positionPubKey: string;
    }
  | {
      readonly kind: "position-nft";
      readonly venue: VenueId;
      readonly poolAddress: string;
      readonly positionPubKey: string;
      readonly nftMint: string | null;
      readonly nftTokenAccount: string | null;
    }
  | {
      readonly kind: "fungible-lp";
      readonly venue: VenueId;
      readonly poolAddress: string;
      readonly positionId: string;
      readonly lpMint: string | null;
      readonly tokenAccount: string | null;
    };

/** Venue-shaped range for ranged venues; `none` for constant-product. */
export type VenueRange =
  | { readonly kind: "bins"; readonly lowerBinId: number; readonly upperBinId: number }
  | { readonly kind: "ticks"; readonly lowerTick: number; readonly upperTick: number }
  | { readonly kind: "none" };

/** One venue-shaped position read; null fields mean unknown, never zero. */
export interface VenuePositionRead {
  readonly venue: VenueId;
  readonly poolAddress: string;
  readonly reference: VenuePositionRef;
  readonly range: VenueRange;
  readonly inRange: boolean | null;
  /** Principal token atomics by venue token order; null when unmeasured. */
  readonly amountXAtomic: string | null;
  readonly amountYAtomic: string | null;
  readonly pendingFeeXAtomic: string | null;
  readonly pendingFeeYAtomic: string | null;
  readonly pendingRewardsUsd: number | null;
  /** True when exit is currently blocked on-chain (e.g. DAMM v2 lock). */
  readonly exitBlocked: boolean | null;
  readonly exitBlockReason: string | null;
}

/** A usable finite number or null (never NaN/Infinity/negative). */
export function finiteNonNegativeOrNull<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: The tag check above establishes a number primitive at this parsing boundary.
  const number = value as number;
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/** A usable finite positive number or null. */
export function finitePositiveOrNull<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: The tag check above establishes a number primitive at this parsing boundary.
  const number = value as number;
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** Safe bigint parse from decimal string; null on malformed input. */
export function parseAtomicOrNull<T>(value: T): bigint | null {
  if (Object.prototype.toString.call(value) !== "[object String]") return null;
  // SAFETY: The tag check above establishes a string primitive at this parsing boundary.
  const text = value as string;
  if (text.length === 0 || !/^\d+$/.test(text)) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}
