/**
 * Paper-trading economics: fee accrual, rebalance benefit estimation, the
 * harvest gate, expected-profit holding days and the reward-claim rent floor.
 * Pure functions over pool/position data so replay and live code can share
 * them.
 */

import { ATA_RENT_EXEMPT_LAMPORTS } from "../adapter-service.js";
import { finiteNonNegativeNumber } from "../execution-helpers.js";
import {
  activeShareEstimate,
  resolvePaperAccrualShare,
  type PaperAccrualResolution,
  type ValuedBinUsd,
} from "../fee-capture.js";
import { type JsonValue } from "../services.js";
import { DAY_MS, finitePositiveNumber } from "./cycle-support.js";

/** Holding period (days) the expected-profit gate prices fee accrual over. */
export function resolveExpectedProfitHoldingDays(config: {
  readonly expectedProfitHoldingMs?: number | null | undefined;
  readonly minYieldExitAgeMs?: number | undefined;
  readonly minRebalanceIntervalMs?: number | undefined;
}): number {
  const override = config.expectedProfitHoldingMs;
  if (override != null && override > 0) return override / DAY_MS;
  return (
    Math.max(config.minYieldExitAgeMs ?? 43_200_000, config.minRebalanceIntervalMs ?? 86_400_000) /
    DAY_MS
  );
}

/** True when a paper compound attempt is due (in range, pending > 0, cadence elapsed). */
export function paperCompoundDue(
  inRange: boolean,
  pendingUsd: number,
  lastCompoundAt: number,
  intervalMs: number,
  now: number,
): boolean {
  return inRange && pendingUsd > 0 && now - lastCompoundAt >= intervalMs;
}

/**
 * Paper notional-fee accrual for one cycle (A4 paper/live parity, #324
 * measured share). A paper position never claims on-chain, so it accrues its
 * share of the pool's REAL fees while the active bin sits in range. The share
 * + fee base resolve down the chain in `resolvePaperAccrualShare`
 * (fee-capture.ts): measured per-bin share × trailing-24h fees when bin
 * reserves could be valued, else stable-window fees × capped concentration,
 * else the legacy uncapped path unchanged. Pure and guard-first: no usable
 * fee base (fees24h and stable both absent/invalid) or dead TVL on a
 * TVL-divided tier accrues 0 — never fabricate. The elapsed window resolves
 * to one scan interval on the first cycle for a position, and is capped at
 * 2× the scan interval afterwards so a long downtime cannot dump a lump of
 * fees into a single cycle. `inRange` is a binary gate (active bin inside
 * [lower, upper]), not a partial weight. Time out of range accrues nothing;
 * the separate churn/IL cost belongs to the position mark, not here. Gross by
 * design: conversion/harvest/round-trip costs are debited ONCE at close
 * (paperCloseCostsUsd) so floored per-cycle netting can never make excess
 * costs disappear — reported expectancy prices the full cost load.
 */
export interface PaperFeeAccrualInput {
  readonly fees24hUsd: number | null | undefined;
  readonly tvlUsd: number;
  readonly depositedUsd: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly firstCycle: boolean;
  readonly elapsedMs: number;
  readonly scanIntervalMs: number;
  /** Half-width of the position's bin range, in bins. Absent → flat TVL slice (legacy). */
  readonly rangeHalfWidthBins?: number | undefined;
  /** DLMM bin step in basis points. Absent → flat TVL slice (legacy). */
  readonly binStep?: number | undefined;
  /** Stable daily fee estimate (stableDailyFeesUsd); absent/null → legacy tier. */
  readonly stableDailyFeesUsd?: number | null | undefined;
  /**
   * USD-valued bin reserves (valueBinsUsd). Null/absent when reserves were
   * not fetched or could not be priced — the measured tier then falls back.
   */
  readonly valuedBins?: ReadonlyArray<ValuedBinUsd> | null | undefined;
  /** Entry distribution ("spot" | "curve" | "bidask") for active-bin weighting. */
  readonly entryDistribution?: string | null | undefined;
}

/** CLAIM-event metadata recorded for every paper accrual (#324 auditability). */
export interface PaperAccrualEventMetadata {
  readonly [key: string]: JsonValue;
  kind: string;
  share: number;
  baseFeesUsd: number;
  source: string;
  poolPerBinUsd: number | null;
  rangeBinsUsd: number | null;
  positionPerBinUsd: number;
  concentration: number | null;
  binsFallbackReason?: string;
}

export interface PaperFeeAccrualDetail {
  readonly accrualUsd: number;
  /** Share/base resolution behind the accrual (null when guarded out entirely). */
  readonly resolution: PaperAccrualResolution | null;
  readonly windowMs: number;
}

/** A usable daily fee base: finite and non-negative, else unknown (null). */
function validDailyFeeBase(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
}

export function computePaperFeeAccrualDetailed(input: PaperFeeAccrualInput): PaperFeeAccrualDetail {
  const windowMs = resolvePaperAccrualWindowMs(input);
  const feesBase = validDailyFeeBase(input.fees24hUsd);
  const stableBase = validDailyFeeBase(input.stableDailyFeesUsd);
  if (!(input.depositedUsd > 0) || !(windowMs > 0) || (feesBase === null && stableBase === null)) {
    return { accrualUsd: 0, resolution: null, windowMs };
  }
  const resolution = resolvePaperAccrualShare({
    fees24hUsd: feesBase,
    stableDailyFeesUsd: stableBase,
    tvlUsd: input.tvlUsd,
    positionSizeUsd: input.depositedUsd,
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
    activeBinId: input.activeBinId,
    rangeHalfWidthBins: input.rangeHalfWidthBins,
    binStep: input.binStep,
    valuedBins: input.valuedBins,
    entryDistribution: input.entryDistribution,
  });
  // Non-measured shares divide by TVL: dead TVL accrues nothing (legacy guard).
  // The measured tier competes against bin reserves, so TVL is not consulted.
  if (resolution.source !== "measured" && !(input.tvlUsd > 0)) {
    return { accrualUsd: 0, resolution, windowMs };
  }
  const accrual = resolution.baseFeesUsd * resolution.share * (windowMs / DAY_MS);
  return {
    accrualUsd: Number.isFinite(accrual) && accrual > 0 ? accrual : 0,
    resolution,
    windowMs,
  };
}

export function computePaperFeeAccrualUsd(input: PaperFeeAccrualInput): number {
  return computePaperFeeAccrualDetailed(input).accrualUsd;
}

/**
 * Accrual window: zero when no time has actually elapsed (tick 0 / duplicate
 * timestamp must never grant a free fee interval); otherwise one scan interval
 * on the first cycle, capped at 2× after (0 when invalid).
 */
function resolvePaperAccrualWindowMs(input: {
  readonly firstCycle: boolean;
  readonly elapsedMs: number;
  readonly scanIntervalMs: number;
}): number {
  if (!(Number.isFinite(input.elapsedMs) && input.elapsedMs > 0)) return 0;
  if (!(Number.isFinite(input.scanIntervalMs) && input.scanIntervalMs > 0)) return 0;
  const dtMs = input.firstCycle
    ? input.scanIntervalMs
    : Math.min(input.elapsedMs, 2 * input.scanIntervalMs);
  return dtMs > 0 ? dtMs : 0;
}

/**
 * Concentration-aware fee share (0 when out of range or unmeasurable).
 * Absent range/binStep falls back to the flat TVL slice (legacy callers).
 */
function resolvePaperFeeShare(input: {
  readonly tvlUsd: number;
  readonly depositedUsd: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly rangeHalfWidthBins?: number | undefined;
  readonly binStep?: number | undefined;
}): number {
  if (input.activeBinId < input.lowerBinId || input.activeBinId > input.upperBinId) return 0;
  if (input.rangeHalfWidthBins != null && input.binStep != null) {
    return activeShareEstimate({
      positionSizeUsd: input.depositedUsd,
      poolTvlUsd: input.tvlUsd,
      rangeHalfWidthBins: input.rangeHalfWidthBins,
      binStep: input.binStep,
    });
  }
  return Math.min(input.depositedUsd / input.tvlUsd, 1);
}

export interface RebalanceBenefitEstimate {
  readonly estimatedFeesUsd: number;
  readonly currentEstimatedFeesUsd: number;
  readonly estimatedCostUsd: number;
  readonly netBenefitUsd: number;
  readonly source: "sdk-simulation" | "pool-heuristic";
  readonly holdingDays: number;
}

interface PaperRebalanceBenefitInput {
  readonly fees24hUsd: number;
  readonly poolTvlUsd: number;
  readonly positionSizeUsd: number;
  readonly activeBinId: number;
  readonly currentLowerBinId: number;
  readonly currentUpperBinId: number;
  readonly newLowerBinId: number;
  readonly newUpperBinId: number;
  readonly binStep: number;
  readonly holdingDays: number;
  readonly rebalanceCostUsd: number;
}

function validPaperRebalanceInput(args: PaperRebalanceBenefitInput): boolean {
  return (
    finiteNonNegativeNumber(args.fees24hUsd) &&
    finitePositiveNumber(args.poolTvlUsd) &&
    finitePositiveNumber(args.positionSizeUsd) &&
    Number.isFinite(args.activeBinId) &&
    finitePositiveNumber(args.binStep) &&
    finitePositiveNumber(args.holdingDays)
  );
}

/**
 * Paper-mode rebalance benefit. Estimate the position's incremental fees over
 * the same stated horizon used by the gas gate, then subtract the configured
 * rebalance cost. A range does not earn the whole pool's fees: its share is
 * position size / TVL with the existing concentration model.
 */
export function estimatePaperRebalanceBenefit(
  args: PaperRebalanceBenefitInput,
): RebalanceBenefitEstimate {
  const estimatedCostUsd = finiteNonNegativeNumber(args.rebalanceCostUsd)
    ? args.rebalanceCostUsd
    : Number.MAX_SAFE_INTEGER;
  if (!validPaperRebalanceInput(args)) {
    return {
      estimatedFeesUsd: 0,
      currentEstimatedFeesUsd: 0,
      estimatedCostUsd,
      netBenefitUsd: -estimatedCostUsd,
      source: "pool-heuristic",
      holdingDays: finitePositiveNumber(args.holdingDays) ? args.holdingDays : 0,
    };
  }
  const feeShareForRange = (lowerBinId: number, upperBinId: number): number =>
    resolvePaperFeeShare({
      tvlUsd: args.poolTvlUsd,
      depositedUsd: args.positionSizeUsd,
      activeBinId: args.activeBinId,
      lowerBinId,
      upperBinId,
      rangeHalfWidthBins: (upperBinId - lowerBinId) / 2,
      binStep: args.binStep,
    });
  const estimatedFeesUsd =
    args.fees24hUsd * feeShareForRange(args.newLowerBinId, args.newUpperBinId) * args.holdingDays;
  const currentEstimatedFeesUsd =
    args.fees24hUsd *
    feeShareForRange(args.currentLowerBinId, args.currentUpperBinId) *
    args.holdingDays;
  if (!Number.isFinite(estimatedFeesUsd) || !Number.isFinite(currentEstimatedFeesUsd)) {
    return {
      estimatedFeesUsd: 0,
      currentEstimatedFeesUsd: 0,
      estimatedCostUsd,
      netBenefitUsd: -estimatedCostUsd,
      source: "pool-heuristic",
      holdingDays: args.holdingDays,
    };
  }
  return {
    estimatedFeesUsd,
    currentEstimatedFeesUsd,
    estimatedCostUsd,
    netBenefitUsd: estimatedFeesUsd - currentEstimatedFeesUsd - estimatedCostUsd,
    source: "pool-heuristic",
    holdingDays: args.holdingDays,
  };
}

/** Resolved harvest-gate economics. Required: the gate's own literals were a
 *  second opinion to the parser defaults for the same three knobs. */
export interface HarvestGateConfig {
  readonly harvestMinNetUsd: number;
  readonly harvestMaxCostPct: number;
  readonly harvestTxCostUsdEst: number;
}

/** Outcome of the economic harvest gate (claim vs skip). */
export interface HarvestGateDecision {
  readonly approved: boolean;
  readonly reason: string;
}

export function evaluateHarvestGate(
  netUsd: number | null,
  config: HarvestGateConfig,
): HarvestGateDecision {
  const minNetUsd = config.harvestMinNetUsd;
  const maxCostPct = config.harvestMaxCostPct;
  const costUsd = config.harvestTxCostUsdEst;
  if (netUsd == null) {
    // Fail CLOSED (was fail-open): unpriceable legs are exactly the thin
    // memecoin/runner pools where a blind claim tx can cost more than the
    // fees it chases, and skipping loses nothing — unswept fees still
    // credit at exit. The poll retries next cycle; once a price resolves
    // the claim proceeds. (A missing getClaimableFeesUsd method still
    // fails open at the call site: no read exists to be conservative with.)
    return {
      approved: false,
      reason:
        "[harvest-gate] pending USD unavailable — claim skipped this cycle (exit sweep still credits pending fees)",
    };
  }
  if (netUsd < minNetUsd) {
    return {
      approved: false,
      reason: `[harvest-gate] net $${netUsd.toFixed(4)} below floor $${minNetUsd} — claim skipped (poll backs off ≤1h; exit sweep still credits)`,
    };
  }
  if (costUsd > maxCostPct * netUsd) {
    return {
      approved: false,
      reason: `[harvest-gate] est cost $${costUsd} > ${maxCostPct * 100}% of net $${netUsd.toFixed(4)} — claim skipped (poll backs off ≤1h; exit sweep still credits)`,
    };
  }
  return {
    approved: true,
    reason: `[harvest-gate] net $${netUsd.toFixed(4)} clears floor $${minNetUsd} and est cost $${costUsd} ≤ ${maxCostPct * 100}% of net`,
  };
}

/**
 * Reward-claim rent floor: a claim may create up to two reward-token ATAs
 * (0.00203928 SOL rent each), so skip claims whose priced rewards do not
 * exceed that rent + the claim transaction fee. Prevents burning ~$0.61 in
 * ATA rent to realize $0.001 of farm rewards.
 */
export const REWARD_CLAIM_ATA_RENT_COUNT = 2;

export interface RewardClaimRentFloorDecision {
  readonly approved: boolean;
  readonly floorUsd: number;
  readonly reason: string;
}

export function evaluateRewardClaimRentFloor(
  pendingRewardsUsd: number | null,
  solPriceUsd: number,
  txCostUsd = 0.001,
): RewardClaimRentFloorDecision {
  if (
    !Number.isFinite(solPriceUsd) ||
    solPriceUsd <= 0 ||
    !Number.isFinite(txCostUsd) ||
    txCostUsd < 0
  ) {
    return {
      approved: false,
      floorUsd: Number.POSITIVE_INFINITY,
      reason:
        "[reward-claim-gate] SOL price/tx-cost unavailable — reward claim skipped (fail-closed)",
    };
  }
  const ataRentUsd = REWARD_CLAIM_ATA_RENT_COUNT * (ATA_RENT_EXEMPT_LAMPORTS / 1e9) * solPriceUsd;
  const floorUsd = ataRentUsd + txCostUsd;
  if (pendingRewardsUsd === null || !Number.isFinite(pendingRewardsUsd)) {
    return {
      approved: false,
      floorUsd,
      reason: `[reward-claim-gate] pending rewards USD unavailable — claim skipped (floor $${floorUsd.toFixed(4)} rent+tx)`,
    };
  }
  if (pendingRewardsUsd <= floorUsd) {
    return {
      approved: false,
      floorUsd,
      reason: `[reward-claim-gate] pending rewards $${pendingRewardsUsd.toFixed(4)} <= rent+tx floor $${floorUsd.toFixed(4)} — claim skipped`,
    };
  }
  return {
    approved: true,
    floorUsd,
    reason: `[reward-claim-gate] pending rewards $${pendingRewardsUsd.toFixed(4)} > rent+tx floor $${floorUsd.toFixed(4)}`,
  };
}
