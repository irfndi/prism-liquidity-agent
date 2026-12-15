import { randomUUID } from "node:crypto";
import type { AppConfig } from "./config-service.js";
import {
  FEE_CAPTURE_REFERENCE_SPAN_PCT,
  PAPER_ACCRUAL_MAX_CONCENTRATION,
  paperCloseCostsUsd,
} from "./fee-capture.js";
import type { OrcaPoolObservation } from "./orca-market-service.js";
import { computeRealizedPnlUsd } from "./pnl.js";
import type { OrcaPaperPositionRecord } from "./types.js";
import { alignTickRange, tickFromPrice } from "./venue-math.js";

/**
 * Paper-only Orca Whirlpool lane.
 *
 * This module is PURE simulation math + deterministic book transitions. It
 * never touches a wallet, signs a transaction, or writes to the Meteora
 * position/paper-cash ledgers. The engine persists its rows in the isolated
 * `orca_paper_positions` table (schema v44) only when
 * `ORCA_PAPER_ENABLED=true` AND `PAPER_TRADING=true`.
 *
 * Model assumptions (prototype, documented in docs/orca-paper-lane.md):
 * - Price range is a percentage band around the tick-derived native price;
 *   aligned tick bounds are recorded for transparency, but no on-chain
 *   Whirlpool position/NFT state is read or written.
 * - Mark value uses the constant-liquidity concentrated-LP value formula
 *   normalized so value at entry equals the deposited USD; quote-token
 *   (tokenY) USD moves scale the mark when both entry/current quote prices
 *   are known (same honesty rule as the Raydium lane).
 * - Fee accrual uses the Orca API's trailing-24h fees × a bounded estimated
 *   share (size/TVL × concentration, capped at 5× and 100%) while the
 *   current price is inside the range, with the same 2× refresh-interval
 *   elapsed cap pattern as Meteora paper accrual. It is a conservative
 *   estimate, not measured Whirlpool liquidity-share capture.
 *   Orca fees are claimable (`feeOwedA/B`), never embedded — so accrued
 *   paper fees are real additive PnL here (unlike fungible LP venues).
 * - Exit checks use paper equity = current value + accrued fees: stop-loss,
 *   take-profit, timebox (in that precedence). Realized PnL subtracts
 *   `paperCloseCostsUsd` (round-trip swaps, harvest, conversion, tx costs).
 * - Admission fails closed on unknown safety data: a pool the Orca API
 *   flags with `hasWarning=true` or a blocked warning is never admitted,
 *   and unknown TVL/fee APR/age/decimals/active-liquidity all reject.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const CLOSE_COST_MODEL = {
  swapCostPct: 0.005,
  harvestCostUsd: 0.01,
  conversionCostPct: 0.05,
  txCostUsd: 0.001,
} as const;

export interface OrcaPaperConfig {
  readonly portfolioUsd: number;
  readonly entrySizeUsd: number;
  readonly maxOpenPositions: number;
  readonly refreshIntervalMs: number;
  readonly minTvlUsd: number;
  readonly minFeeAprPct: number;
  readonly minPoolAgeHours: number;
  readonly rangeHalfWidthPct: number;
  readonly takeProfitPct: number;
  readonly stopLossPct: number;
  readonly maxHoldMs: number;
}

export interface OrcaWhirlpoolLpValueParams {
  readonly depositedUsd: number;
  readonly entryPrice: number;
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly currentPrice: number;
  /**
   * Quote-token (tokenY) USD price at entry/now. When both are finite
   * positive, the native-price mark is scaled by current/entry so
   * quote-token USD moves are reflected; when either is missing/invalid
   * the scale is 1 (legacy rows without a stored entry quote price use the
   * same ratio-1 fallback).
   */
  readonly entryQuotePriceUsd?: number | null | undefined;
  readonly currentQuotePriceUsd?: number | null | undefined;
}

export interface OrcaWhirlpoolFeeShareParams {
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  readonly entryPrice: number;
  readonly lowerPrice: number;
  readonly upperPrice: number;
}

export interface OrcaPaperFeeAccrualParams extends OrcaWhirlpoolFeeShareParams {
  readonly fees24hUsd: number;
  readonly currentPrice: number;
  readonly elapsedMs: number;
  readonly refreshIntervalMs: number;
}

export interface OrcaPaperExitDecision {
  readonly reason: "stop-loss" | "take-profit" | "timebox";
  readonly realizedPnlUsd: number;
  readonly closeCostsUsd: number;
}

export interface EvaluateOrcaPaperLaneInput {
  readonly now: number;
  readonly config: OrcaPaperConfig;
  readonly positions: ReadonlyArray<OrcaPaperPositionRecord>;
  readonly observations: ReadonlyArray<OrcaPoolObservation>;
  /** Injectable id factory for deterministic tests. */
  readonly makePositionId?: (poolAddress: string) => string;
}

export interface OrcaPaperClosedSummary {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly reason: string;
  readonly realizedPnlUsd: number;
  readonly closeCostsUsd: number;
}

export interface OrcaPaperLaneChanges {
  readonly activeUpdates: ReadonlyArray<OrcaPaperPositionRecord>;
  readonly closedPositions: ReadonlyArray<OrcaPaperPositionRecord>;
  readonly openedPositions: ReadonlyArray<OrcaPaperPositionRecord>;
  readonly closed: ReadonlyArray<OrcaPaperClosedSummary>;
}

export interface OrcaPaperBookSummary {
  readonly openPositions: number;
  readonly closedPositions: number;
  readonly openDepositedUsd: number;
  readonly openValueUsd: number;
  readonly openFeesUsd: number;
  readonly openUnrealizedPnlUsd: number;
  readonly realizedPnlUsd: number;
  readonly openEquityUsd: number;
}

function finitePositive(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
}

function finiteNonNegative(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

function finiteSigned(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : 0;
}

function allFinitePositive(values: ReadonlyArray<number | null | undefined>): boolean {
  return values.every((value) => finitePositive(value));
}

function numberOrDefault(value: number | undefined, fallback: number): number {
  return value ?? fallback;
}

/** Map resolved AppConfig fields to the pure paper-lane configuration. */
export function orcaPaperConfigFrom(config: AppConfig, refreshIntervalMs: number): OrcaPaperConfig {
  return {
    portfolioUsd: numberOrDefault(config.orcaPaperPortfolioUsd, 1000),
    entrySizeUsd: numberOrDefault(config.orcaPaperEntrySizeUsd, 100),
    maxOpenPositions: numberOrDefault(config.orcaPaperMaxOpenPositions, 3),
    refreshIntervalMs,
    minTvlUsd: numberOrDefault(config.orcaPaperMinTvlUsd, 20_000),
    minFeeAprPct: numberOrDefault(config.orcaPaperMinFeeAprPct, 50),
    minPoolAgeHours: numberOrDefault(config.orcaPaperMinPoolAgeHours, 24),
    rangeHalfWidthPct: numberOrDefault(config.orcaPaperRangeHalfWidthPct, 0.15),
    takeProfitPct: numberOrDefault(config.orcaPaperTakeProfitPct, 0.1),
    stopLossPct: numberOrDefault(config.orcaPaperStopLossPct, 0.15),
    maxHoldMs: numberOrDefault(config.orcaPaperMaxHoldHours, 12) * 3_600_000,
  };
}

/**
 * Value in tokenY terms for 1 unit of liquidity in a constant-liquidity
 * concentrated position spanning [lowerPrice, upperPrice] at `price`
 * (tokenY per tokenX). Standard concentrated-liquidity piecewise formula.
 */
function clmmValuePerLiquidity(price: number, lowerPrice: number, upperPrice: number): number {
  const sqrtLower = Math.sqrt(lowerPrice);
  const sqrtUpper = Math.sqrt(upperPrice);
  if (price <= lowerPrice) {
    return (1 / sqrtLower - 1 / sqrtUpper) * price;
  }
  if (price >= upperPrice) {
    return sqrtUpper - sqrtLower;
  }
  const sqrtPrice = Math.sqrt(price);
  return (1 / sqrtPrice - 1 / sqrtUpper) * price + (sqrtPrice - sqrtLower);
}

function hasValidLpValueInputs(params: OrcaWhirlpoolLpValueParams): boolean {
  if (
    !allFinitePositive([
      params.depositedUsd,
      params.entryPrice,
      params.lowerPrice,
      params.upperPrice,
      params.currentPrice,
    ])
  ) {
    return false;
  }
  return (
    params.lowerPrice < params.upperPrice &&
    params.entryPrice >= params.lowerPrice &&
    params.entryPrice <= params.upperPrice
  );
}

function quoteUsdScale(
  entryQuotePriceUsd: number | null | undefined,
  currentQuotePriceUsd: number | null | undefined,
): number {
  if (!finitePositive(entryQuotePriceUsd) || !finitePositive(currentQuotePriceUsd)) return 1;
  const ratio = currentQuotePriceUsd / entryQuotePriceUsd;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}

/**
 * Simulated concentrated-LP USD mark, normalized so the entry price values
 * the position at exactly `depositedUsd`. Invalid inputs fall back to the
 * cost basis (never NaN/negative).
 */
export function computeOrcaWhirlpoolLpValueUsd(params: OrcaWhirlpoolLpValueParams): number {
  const { depositedUsd, entryPrice, lowerPrice, upperPrice, currentPrice } = params;
  if (!hasValidLpValueInputs(params)) return finiteNonNegative(depositedUsd);
  const entryValue = clmmValuePerLiquidity(entryPrice, lowerPrice, upperPrice);
  const currentValue = clmmValuePerLiquidity(currentPrice, lowerPrice, upperPrice);
  if (!finitePositive(entryValue) || !(currentValue > 0) || !Number.isFinite(currentValue)) {
    return depositedUsd;
  }
  const value =
    depositedUsd *
    (currentValue / entryValue) *
    quoteUsdScale(params.entryQuotePriceUsd, params.currentQuotePriceUsd);
  return Number.isFinite(value) && value >= 0 ? value : depositedUsd;
}

/**
 * Estimated share of pool fees captured while in range: proportional TVL
 * slice × range concentration, capped at `PAPER_ACCRUAL_MAX_CONCENTRATION`
 * (5×) and 100%. Fails closed (0) on non-positive/unusable inputs.
 */
export function computeOrcaWhirlpoolFeeShare(params: OrcaWhirlpoolFeeShareParams): number {
  const { positionSizeUsd, poolTvlUsd, entryPrice, lowerPrice, upperPrice } = params;
  if (
    !finitePositive(positionSizeUsd) ||
    !finitePositive(poolTvlUsd) ||
    !finitePositive(entryPrice) ||
    !finitePositive(lowerPrice) ||
    !finitePositive(upperPrice) ||
    lowerPrice >= upperPrice
  ) {
    return 0;
  }
  const spanPct = (upperPrice - lowerPrice) / entryPrice;
  if (!(spanPct > 0)) return 0;
  const concentration = Math.min(
    Math.max(FEE_CAPTURE_REFERENCE_SPAN_PCT / spanPct, 1),
    PAPER_ACCRUAL_MAX_CONCENTRATION,
  );
  const share = Math.min((positionSizeUsd / poolTvlUsd) * concentration, 1);
  return Number.isFinite(share) && share > 0 ? share : 0;
}

function hasInRangeAccrualPrice(params: OrcaPaperFeeAccrualParams): boolean {
  return (
    finitePositive(params.currentPrice) &&
    params.currentPrice >= params.lowerPrice &&
    params.currentPrice <= params.upperPrice
  );
}

function hasValidAccrualWindow(params: OrcaPaperFeeAccrualParams): boolean {
  return (
    Number.isFinite(params.elapsedMs) &&
    Number.isFinite(params.refreshIntervalMs) &&
    params.elapsedMs > 0 &&
    params.refreshIntervalMs > 0
  );
}

/**
 * One refresh interval of paper fee accrual while price is inside the
 * range. Elapsed time is capped at 2× the refresh interval (same anti-lump
 * guard as Meteora paper accrual). Out-of-range, missing fee/TVL, or
 * invalid elapsed windows accrue 0 — never fabricate.
 */
export function computeOrcaPaperFeeAccrual(params: OrcaPaperFeeAccrualParams): number {
  if (
    !finitePositive(params.fees24hUsd) ||
    !finitePositive(params.poolTvlUsd) ||
    !hasInRangeAccrualPrice(params) ||
    !hasValidAccrualWindow(params)
  ) {
    return 0;
  }
  const windowMs = Math.min(params.elapsedMs, 2 * params.refreshIntervalMs);
  const share = computeOrcaWhirlpoolFeeShare(params);
  if (!(share > 0)) return 0;
  const accrual = params.fees24hUsd * share * (windowMs / DAY_MS);
  return Number.isFinite(accrual) && accrual > 0 ? accrual : 0;
}

/** Active in-range liquidity (decimal string) is a usable positive amount. */
export function hasPositiveActiveLiquidity(activeLiquidity: string | null): boolean {
  if (activeLiquidity === null || !/^\d+$/.test(activeLiquidity)) return false;
  try {
    return BigInt(activeLiquidity) > 0n;
  } catch {
    return false;
  }
}

function hasUsableFeeRate(observation: OrcaPoolObservation): boolean {
  return (
    observation.feeRatePpm !== null &&
    Number.isFinite(observation.feeRatePpm) &&
    observation.feeRatePpm >= 0
  );
}

function hasNoOrcaSafetyFlag(observation: OrcaPoolObservation): boolean {
  // Orca's own safety flags fail closed: a warned/blocked pool is never
  // admitted — the API explicitly distrusts it.
  return (
    observation.hasWarning !== true && !observation.warnings.some((w) => w.includes("blocked"))
  );
}

function hasValidWhirlpoolAdmission(observation: OrcaPoolObservation): boolean {
  return (
    observation.venue === "orca-whirlpool" &&
    finitePositive(observation.priceNative) &&
    finitePositive(observation.tickSpacing) &&
    observation.currentTick !== null &&
    Number.isSafeInteger(observation.currentTick) &&
    hasUsableFeeRate(observation) &&
    observation.tokenX.decimals !== null &&
    observation.tokenY.decimals !== null &&
    hasPositiveActiveLiquidity(observation.activeLiquidity) &&
    hasNoOrcaSafetyFlag(observation)
  );
}

function meetsPaperMarketFloors(
  observation: OrcaPoolObservation,
  config: Pick<OrcaPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
): boolean {
  return (
    observation.tvlUsd !== null &&
    observation.tvlUsd >= config.minTvlUsd &&
    observation.volume24hUsd !== null &&
    observation.volume24hUsd > 0 &&
    observation.feeAprPct !== null &&
    observation.feeAprPct >= config.minFeeAprPct &&
    observation.poolAgeHours !== null &&
    observation.poolAgeHours >= config.minPoolAgeHours
  );
}

export function isOrcaPaperCandidate(
  observation: OrcaPoolObservation,
  config: Pick<OrcaPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
): boolean {
  return hasValidWhirlpoolAdmission(observation) && meetsPaperMarketFloors(observation, config);
}

/**
 * Paper exit decision for an existing open position using its already-updated
 * mark/fees. Precedence: stop-loss → take-profit → timebox. Realized PnL
 * subtracts the modeled paper close costs.
 */
export function evaluateOrcaPaperExit(
  position: OrcaPaperPositionRecord,
  now: number,
  config: Pick<OrcaPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs">,
): OrcaPaperExitDecision | null {
  if (position.closedAt !== null || !finitePositive(position.depositedUsd)) return null;
  if (!Number.isFinite(now) || !Number.isFinite(position.openedAt)) return null;
  const equityUsd =
    finiteNonNegative(position.currentValueUsd) + finiteNonNegative(position.cumulativeFeesUsd);
  const depositedUsd = position.depositedUsd;
  const ageMs = Math.max(now - position.openedAt, 0);
  const toleranceUsd =
    Number.EPSILON * 8 * Math.max(1, Math.abs(depositedUsd), Math.abs(equityUsd));
  const stopLossThreshold = depositedUsd * (1 - config.stopLossPct);
  const takeProfitThreshold = depositedUsd * (1 + config.takeProfitPct);
  const reason: OrcaPaperExitDecision["reason"] | null =
    equityUsd <= stopLossThreshold + toleranceUsd
      ? "stop-loss"
      : equityUsd >= takeProfitThreshold - toleranceUsd
        ? "take-profit"
        : ageMs >= config.maxHoldMs
          ? "timebox"
          : null;
  if (reason === null) return null;
  const closeCostsUsd = paperCloseCostsUsd({
    positionSizeUsd: depositedUsd,
    ageDays: ageMs / DAY_MS,
    cumulativeGrossFeesUsd: finiteNonNegative(position.cumulativeFeesUsd),
    ...CLOSE_COST_MODEL,
  });
  const grossRealizedUsd = computeRealizedPnlUsd(
    finiteNonNegative(position.currentValueUsd),
    finiteNonNegative(position.cumulativeFeesUsd),
    depositedUsd,
  );
  return {
    reason,
    closeCostsUsd,
    realizedPnlUsd: grossRealizedUsd - closeCostsUsd,
  };
}

interface UpdatedOpenPosition {
  readonly active?: OrcaPaperPositionRecord;
  readonly closed?: OrcaPaperPositionRecord;
  readonly closedSummary?: OrcaPaperClosedSummary;
}

function buildClosedOutcome(
  position: OrcaPaperPositionRecord,
  exit: OrcaPaperExitDecision,
  now: number,
): UpdatedOpenPosition {
  const closed: OrcaPaperPositionRecord = {
    ...position,
    closedAt: now,
    closeReason: exit.reason,
    realizedPnlUsd: exit.realizedPnlUsd,
  };
  return {
    closed,
    closedSummary: {
      positionId: closed.positionId,
      poolAddress: closed.poolAddress,
      reason: exit.reason,
      realizedPnlUsd: exit.realizedPnlUsd,
      closeCostsUsd: exit.closeCostsUsd,
    },
  };
}

function closeIfDue(
  position: OrcaPaperPositionRecord,
  now: number,
  config: OrcaPaperConfig,
): UpdatedOpenPosition | null {
  const exit = evaluateOrcaPaperExit(position, now, config);
  return exit === null ? null : buildClosedOutcome(position, exit, now);
}

function updateOpenPosition(
  position: OrcaPaperPositionRecord,
  observation: OrcaPoolObservation | undefined,
  now: number,
  config: OrcaPaperConfig,
): UpdatedOpenPosition | null {
  if (position.closedAt !== null) return null;
  const currentPrice = observation?.priceNative ?? null;
  if (observation === undefined || !finitePositive(currentPrice)) {
    // A missing/unpriced observation must not disable exits forever: a
    // paper position still timebox-closes at its last stored mark/fees so
    // it cannot lock a slot and virtual cash indefinitely.
    return closeIfDue(position, now, config);
  }
  const elapsedMs = Math.max(now - position.lastAccruedAt, 0);
  const accrualUsd = computeOrcaPaperFeeAccrual({
    fees24hUsd: observation.fees24hUsd ?? 0,
    poolTvlUsd: observation.tvlUsd ?? 0,
    positionSizeUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    elapsedMs,
    refreshIntervalMs: config.refreshIntervalMs,
  });
  const currentValueUsd = computeOrcaWhirlpoolLpValueUsd({
    depositedUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    entryQuotePriceUsd: position.entryQuotePriceUsd,
    currentQuotePriceUsd: observation.tokenYPriceUsd,
  });
  const updated: OrcaPaperPositionRecord = {
    ...position,
    currentValueUsd,
    cumulativeFeesUsd: finiteNonNegative(position.cumulativeFeesUsd) + accrualUsd,
    lastAccruedAt: now,
  };
  const exit = evaluateOrcaPaperExit(updated, now, config);
  return exit === null ? { active: updated } : buildClosedOutcome(updated, exit, now);
}

function remainingOpenPositions(
  positions: ReadonlyArray<OrcaPaperPositionRecord>,
  closedIds: ReadonlySet<string>,
): ReadonlyArray<OrcaPaperPositionRecord> {
  return positions.filter(
    (position) => position.closedAt === null && !closedIds.has(position.positionId),
  );
}

function rankCandidates(
  observations: ReadonlyArray<OrcaPoolObservation>,
  excludedPools: ReadonlySet<string>,
  config: OrcaPaperConfig,
): ReadonlyArray<OrcaPoolObservation> {
  return observations
    .filter(
      (observation) =>
        !excludedPools.has(observation.poolAddress) && isOrcaPaperCandidate(observation, config),
    )
    .slice()
    .sort(
      (a, b) =>
        (b.feeAprPct ?? 0) - (a.feeAprPct ?? 0) ||
        (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0) ||
        a.poolAddress.localeCompare(b.poolAddress),
    );
}

function isValidTokenDecimals(decimals: number | null): decimals is number {
  return decimals !== null && Number.isInteger(decimals) && decimals >= 0;
}

function atomicPriceScale(observation: OrcaPoolObservation): number | null {
  const decimalsX = observation.tokenX.decimals;
  const decimalsY = observation.tokenY.decimals;
  if (!isValidTokenDecimals(decimalsX) || !isValidTokenDecimals(decimalsY)) return null;
  // Human price = atomic price × 10^(decimalsX − decimalsY); tickFromPrice
  // expects the atomic tokenY/tokenX ratio.
  const scale = 10 ** (decimalsX - decimalsY);
  return Number.isFinite(scale) && scale > 0 ? scale : null;
}

function alignedTickBounds(
  observation: OrcaPoolObservation,
  lowerPrice: number,
  upperPrice: number,
) {
  const none = { lowerTick: null, upperTick: null };
  const tickSpacing = observation.tickSpacing;
  if (!finitePositive(tickSpacing)) return none;
  const atomicScale = atomicPriceScale(observation);
  if (atomicScale === null) return none;
  const lo = tickFromPrice(lowerPrice / atomicScale);
  const hi = tickFromPrice(upperPrice / atomicScale);
  if (lo === null || hi === null) return none;
  const aligned = alignTickRange({ tickSpacing, lowerTick: lo, upperTick: hi });
  if (aligned === null) return none;
  return { lowerTick: aligned.lowerTick, upperTick: aligned.upperTick };
}

function priceBandAround(price: number, halfWidthPct: number) {
  if (!finitePositive(halfWidthPct) || halfWidthPct >= 1) return null;
  const lowerPrice = price * (1 - halfWidthPct);
  const upperPrice = price * (1 + halfWidthPct);
  if (!(lowerPrice > 0) || !(upperPrice > lowerPrice) || !Number.isFinite(upperPrice)) {
    return null;
  }
  return { lowerPrice, upperPrice };
}

function buildPaperPosition(
  observation: OrcaPoolObservation,
  config: OrcaPaperConfig,
  now: number,
  makePositionId: (poolAddress: string) => string,
): OrcaPaperPositionRecord | null {
  const price = observation.priceNative;
  if (!finitePositive(price) || !finitePositive(config.entrySizeUsd)) return null;
  const band = priceBandAround(price, config.rangeHalfWidthPct);
  if (band === null) return null;
  const { lowerPrice, upperPrice } = band;
  // Record spacing-aligned tick bounds for transparency (the simulation
  // marks off the price band; tick alignment never fabricates a position
  // the price band did not define).
  const alignedTicks = alignedTickBounds(observation, lowerPrice, upperPrice);
  const tickSpacing = observation.tickSpacing;
  return {
    positionId: makePositionId(observation.poolAddress),
    poolAddress: observation.poolAddress,
    venue: "orca-whirlpool",
    pairName: observation.pairName,
    tokenXMint: observation.tokenX.mint,
    tokenXSymbol: observation.tokenX.symbol,
    tokenXDecimals: observation.tokenX.decimals,
    tokenYMint: observation.tokenY.mint,
    tokenYSymbol: observation.tokenY.symbol,
    tokenYDecimals: observation.tokenY.decimals,
    entryPriceNative: price,
    entryQuotePriceUsd: finitePositive(observation.tokenYPriceUsd)
      ? observation.tokenYPriceUsd
      : null,
    entryTick: observation.currentTick,
    lowerTick: alignedTicks.lowerTick,
    upperTick: alignedTicks.upperTick,
    tickSpacing: finitePositive(tickSpacing) ? tickSpacing : null,
    lowerPrice,
    upperPrice,
    depositedUsd: config.entrySizeUsd,
    currentValueUsd: config.entrySizeUsd,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: observation.feeAprPct,
    entryTvlUsd: observation.tvlUsd ?? 0,
    entryFeeRatePpm: observation.feeRatePpm,
    entryPoolAgeHours: observation.poolAgeHours,
    openedAt: now,
    lastAccruedAt: now,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
  };
}

function sumClosedRealized(positions: ReadonlyArray<OrcaPaperPositionRecord>): number {
  let total = 0;
  for (const position of positions) {
    if (
      position.closedAt !== null &&
      position.realizedPnlUsd !== null &&
      Number.isFinite(position.realizedPnlUsd)
    ) {
      total += position.realizedPnlUsd;
    }
  }
  return total;
}

interface AdvancedPaperBook {
  readonly activeUpdates: ReadonlyArray<OrcaPaperPositionRecord>;
  readonly closedPositions: ReadonlyArray<OrcaPaperPositionRecord>;
  readonly closed: ReadonlyArray<OrcaPaperClosedSummary>;
  readonly closedIds: ReadonlySet<string>;
  readonly closedPools: ReadonlySet<string>;
}

function advanceOpenPositionBook(
  positions: ReadonlyArray<OrcaPaperPositionRecord>,
  observationByPool: ReadonlyMap<string, OrcaPoolObservation>,
  now: number,
  config: OrcaPaperConfig,
): AdvancedPaperBook {
  const activeUpdates: OrcaPaperPositionRecord[] = [];
  const closedPositions: OrcaPaperPositionRecord[] = [];
  const closed: OrcaPaperClosedSummary[] = [];
  const closedIds = new Set<string>();
  const closedPools = new Set<string>();
  for (const position of positions) {
    if (position.closedAt !== null) continue;
    const updated = updateOpenPosition(
      position,
      observationByPool.get(position.poolAddress),
      now,
      config,
    );
    if (updated === null) continue;
    if (updated.closed !== undefined && updated.closedSummary !== undefined) {
      closedPositions.push(updated.closed);
      closed.push(updated.closedSummary);
      closedIds.add(position.positionId);
      closedPools.add(position.poolAddress);
      continue;
    }
    if (updated.active !== undefined) activeUpdates.push(updated.active);
  }
  return { activeUpdates, closedPositions, closed, closedIds, closedPools };
}

interface PaperEntryCapacity {
  readonly availableCashUsd: number;
  readonly slots: number;
  readonly openPools: ReadonlySet<string>;
}

function computePaperEntryCapacity(
  positions: ReadonlyArray<OrcaPaperPositionRecord>,
  book: AdvancedPaperBook,
  config: OrcaPaperConfig,
): PaperEntryCapacity {
  const remainingOpen = remainingOpenPositions(positions, book.closedIds);
  const openPools = new Set(remainingOpen.map((position) => position.poolAddress));
  const investedUsd = remainingOpen.reduce(
    (sum, position) => sum + finiteNonNegative(position.depositedUsd),
    0,
  );
  const realizedUsd =
    sumClosedRealized(positions) +
    book.closedPositions.reduce((sum, position) => sum + finiteSigned(position.realizedPnlUsd), 0);
  const portfolioValid = Number.isFinite(config.portfolioUsd);
  const portfolioUsd = portfolioValid ? Math.max(0, config.portfolioUsd) : 0;
  const entrySizeUsd = finitePositive(config.entrySizeUsd) ? config.entrySizeUsd : 0;
  const maxOpenPositions = Number.isFinite(config.maxOpenPositions)
    ? Math.max(0, Math.trunc(config.maxOpenPositions))
    : 0;
  const canEnter = portfolioValid && entrySizeUsd > 0;
  return {
    availableCashUsd: canEnter ? Math.max(0, portfolioUsd + realizedUsd - investedUsd) : 0,
    slots: canEnter ? Math.max(0, maxOpenPositions - remainingOpen.length) : 0,
    openPools,
  };
}

function openPaperCandidates(
  observations: ReadonlyArray<OrcaPoolObservation>,
  excludedPools: ReadonlySet<string>,
  config: OrcaPaperConfig,
  now: number,
  capacity: PaperEntryCapacity,
  makePositionId: (poolAddress: string) => string,
): ReadonlyArray<OrcaPaperPositionRecord> {
  const opened: OrcaPaperPositionRecord[] = [];
  let slots = capacity.slots;
  let availableCashUsd = capacity.availableCashUsd;
  for (const observation of rankCandidates(observations, excludedPools, config)) {
    if (slots <= 0 || availableCashUsd < config.entrySizeUsd) break;
    const created = buildPaperPosition(observation, config, now, makePositionId);
    if (created === null) continue;
    opened.push(created);
    slots -= 1;
    availableCashUsd -= created.depositedUsd;
  }
  return opened;
}

/**
 * Advance the paper-only Orca book by one refresh: mark/accrue/exits for
 * open positions, then open qualified candidates while slots and virtual
 * cash remain. Pure: returns rows to persist; the caller owns DB writes
 * and logging.
 */
export function evaluateOrcaPaperLane(input: EvaluateOrcaPaperLaneInput): OrcaPaperLaneChanges {
  const { now, config, positions, observations } = input;
  const observationByPool = new Map<string, OrcaPoolObservation>(
    observations.map((observation) => [observation.poolAddress, observation]),
  );
  const uniqueObservations = [...observationByPool.values()];
  const book = advanceOpenPositionBook(positions, observationByPool, now, config);
  const capacity = computePaperEntryCapacity(positions, book, config);
  const excludedPools = new Set([...capacity.openPools, ...book.closedPools]);
  const makePositionId = input.makePositionId ?? defaultPositionId;
  const openedPositions = openPaperCandidates(
    uniqueObservations,
    excludedPools,
    config,
    now,
    capacity,
    makePositionId,
  );
  return {
    activeUpdates: book.activeUpdates,
    closedPositions: book.closedPositions,
    openedPositions,
    closed: book.closed,
  };
}

function defaultPositionId(poolAddress: string): string {
  return `orca-paper-${poolAddress}-${randomUUID()}`;
}

export function summarizeOrcaPaperBook(
  positions: ReadonlyArray<OrcaPaperPositionRecord>,
): OrcaPaperBookSummary {
  let openPositions = 0;
  let closedPositions = 0;
  let openDepositedUsd = 0;
  let openValueUsd = 0;
  let openFeesUsd = 0;
  let realizedPnlUsd = 0;
  for (const position of positions) {
    if (position.closedAt !== null) {
      closedPositions += 1;
      if (position.realizedPnlUsd !== null && Number.isFinite(position.realizedPnlUsd)) {
        realizedPnlUsd += position.realizedPnlUsd;
      }
      continue;
    }
    openPositions += 1;
    openDepositedUsd += finiteNonNegative(position.depositedUsd);
    openValueUsd += finiteNonNegative(position.currentValueUsd);
    openFeesUsd += finiteNonNegative(position.cumulativeFeesUsd);
  }
  const openUnrealizedPnlUsd = openValueUsd + openFeesUsd - openDepositedUsd;
  return {
    openPositions,
    closedPositions,
    openDepositedUsd,
    openValueUsd,
    openFeesUsd,
    openUnrealizedPnlUsd,
    realizedPnlUsd,
    openEquityUsd: openValueUsd + openFeesUsd,
  };
}
