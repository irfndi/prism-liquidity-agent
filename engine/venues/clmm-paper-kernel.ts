/**
 * Shared pure CLMM paper kernel used by the paper-only Raydium CLMM and Orca
 * Whirlpool lanes.
 *
 * Everything here is fail-closed simulation math + deterministic book
 * transitions: never touches a wallet, signs a transaction, or writes to a
 * ledger. Venue modules retain only their provider-specific observation
 * shaping, admission guards and persisted record field mapping.
 *
 * Failure modes guarded here (all resolve to null/0/false, never throw):
 * - invalid/non-finite/out-of-range prices, deposits, fee/TVL, elapsed windows
 * - inverted price bands or invalid range half-widths
 * - non-finite config values (portfolio/slots fail closed, never open)
 * - missing/unpriced observations (timebox exit still evaluates; mark stays)
 * - decimal/tick-spacing failures in tick-range geometry
 */
import {
  FEE_CAPTURE_REFERENCE_SPAN_PCT,
  PAPER_ACCRUAL_MAX_CONCENTRATION,
  paperCloseCostsUsd,
} from "../fee-capture.js";
import { computeRealizedPnlUsd } from "../pnl.js";
import { alignTickRange, tickFromPrice } from "../venue-math.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const CLMM_PAPER_CLOSE_COST_MODEL = {
  swapCostPct: 0.005,
  harvestCostUsd: 0.01,
  conversionCostPct: 0.05,
  txCostUsd: 0.001,
} as const;

export interface ClmmPaperConfig {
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

export interface ClmmLpValueParams {
  readonly depositedUsd: number;
  readonly entryPrice: number;
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly currentPrice: number;
  /**
   * Quote-token USD price at entry/now. When both are finite positive, the
   * native-price mark is scaled by current/entry so quote-token USD moves are
   * reflected; when either is missing/invalid the scale is 1 (the native mark
   * stands, never a fabricated quote move).
   */
  readonly entryQuotePriceUsd?: number | null | undefined;
  readonly currentQuotePriceUsd?: number | null | undefined;
}

export interface ClmmFeeShareParams {
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  readonly entryPrice: number;
  readonly lowerPrice: number;
  readonly upperPrice: number;
}

export interface ClmmPaperFeeAccrualParams extends ClmmFeeShareParams {
  readonly fees24hUsd: number;
  readonly currentPrice: number;
  readonly elapsedMs: number;
  readonly refreshIntervalMs: number;
}

export interface ClmmPaperExitDecision {
  readonly reason: "stop-loss" | "take-profit" | "timebox";
  readonly realizedPnlUsd: number;
  readonly closeCostsUsd: number;
}

export interface ClmmPaperPositionBase {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly entryPriceNative: number;
  readonly entryQuotePriceUsd: number | null;
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesUsd: number;
  readonly openedAt: number;
  readonly lastAccruedAt: number;
  readonly closedAt: number | null;
  readonly closeReason: string | null;
  readonly realizedPnlUsd: number | null;
}

/** Normalized CLMM pool view shared by both paper lanes. */
export interface ClmmPaperObservationView {
  readonly poolAddress: string;
  readonly priceNative: number | null;
  readonly tvlUsd: number | null;
  readonly fees24hUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly feeAprPct: number | null;
  readonly poolAgeHours: number | null;
  readonly quotePriceUsd: number | null;
}

export interface ClmmPaperObservationInput {
  readonly poolAddress: string;
  readonly priceNative?: number | null | undefined;
  readonly tvlUsd?: number | null | undefined;
  readonly fees24hUsd?: number | null | undefined;
  readonly volume24hUsd?: number | null | undefined;
  readonly feeAprPct?: number | null | undefined;
  readonly poolAgeHours?: number | null | undefined;
  readonly quotePriceUsd?: number | null | undefined;
}

export interface ClmmPaperClosedSummary {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly reason: string;
  readonly realizedPnlUsd: number;
  readonly closeCostsUsd: number;
}

export interface ClmmPaperLaneChanges<TPosition extends ClmmPaperPositionBase> {
  readonly activeUpdates: ReadonlyArray<TPosition>;
  readonly closedPositions: ReadonlyArray<TPosition>;
  readonly openedPositions: ReadonlyArray<TPosition>;
  readonly closed: ReadonlyArray<ClmmPaperClosedSummary>;
}

export interface ClmmPaperBookSummary {
  readonly openPositions: number;
  readonly closedPositions: number;
  readonly openDepositedUsd: number;
  readonly openValueUsd: number;
  readonly openFeesUsd: number;
  readonly openUnrealizedPnlUsd: number;
  readonly realizedPnlUsd: number;
  readonly openEquityUsd: number;
}

export interface ClmmPaperLaneAdapter<TObservation, TPosition extends ClmmPaperPositionBase> {
  readonly viewObservation: (observation: TObservation) => ClmmPaperObservationView;
  readonly isCandidate: (observation: TObservation, config: ClmmPaperConfig) => boolean;
  readonly buildPosition: (
    observation: TObservation,
    view: ClmmPaperObservationView,
    config: ClmmPaperConfig,
    now: number,
    makePositionId: (poolAddress: string) => string,
  ) => TPosition | null;
}

export interface ClmmPaperLaneInput<TObservation, TPosition extends ClmmPaperPositionBase> {
  readonly now: number;
  readonly config: ClmmPaperConfig;
  readonly positions: ReadonlyArray<TPosition>;
  readonly observations: ReadonlyArray<TObservation>;
  readonly makePositionId: (poolAddress: string) => string;
  readonly adapter: ClmmPaperLaneAdapter<TObservation, TPosition>;
}

export interface ClmmPaperConfigValues {
  readonly portfolioUsd?: number | undefined;
  readonly entrySizeUsd?: number | undefined;
  readonly maxOpenPositions?: number | undefined;
  readonly refreshIntervalMs: number;
  readonly minTvlUsd?: number | undefined;
  readonly minFeeAprPct?: number | undefined;
  readonly minPoolAgeHours?: number | undefined;
  readonly rangeHalfWidthPct?: number | undefined;
  readonly takeProfitPct?: number | undefined;
  readonly stopLossPct?: number | undefined;
  readonly maxHoldHours?: number | undefined;
}

export function finitePositive(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
}

function finiteNonNegative(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

function finiteSigned(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : 0;
}

function finiteNumberOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

function finiteNonNegativeOrNull(value: number | null | undefined): number | null {
  const finite = finiteNumberOrNull(value);
  return finite !== null && finite >= 0 ? finite : null;
}

function allFinitePositive(values: ReadonlyArray<number | null | undefined>): boolean {
  return values.every((value) => finitePositive(value));
}

function numberOrDefault(value: number | undefined, fallback: number): number {
  return value ?? fallback;
}

/** Map resolved venue paper fields to the shared pure lane configuration. */
export function resolveClmmPaperConfig(values: ClmmPaperConfigValues): ClmmPaperConfig {
  return {
    portfolioUsd: numberOrDefault(values.portfolioUsd, 1_000),
    entrySizeUsd: numberOrDefault(values.entrySizeUsd, 100),
    maxOpenPositions: numberOrDefault(values.maxOpenPositions, 3),
    refreshIntervalMs: values.refreshIntervalMs,
    minTvlUsd: numberOrDefault(values.minTvlUsd, 20_000),
    minFeeAprPct: numberOrDefault(values.minFeeAprPct, 50),
    minPoolAgeHours: numberOrDefault(values.minPoolAgeHours, 24),
    rangeHalfWidthPct: numberOrDefault(values.rangeHalfWidthPct, 0.15),
    takeProfitPct: numberOrDefault(values.takeProfitPct, 0.1),
    stopLossPct: numberOrDefault(values.stopLossPct, 0.15),
    maxHoldMs: numberOrDefault(values.maxHoldHours, 12) * 3_600_000,
  };
}

/**
 * Normalize a venue observation into the shared CLMM view. Invalid/unusable
 * numbers collapse to explicit null (unknown) instead of NaN/Infinity.
 */
export function normalizeClmmPaperObservation(
  input: ClmmPaperObservationInput,
): ClmmPaperObservationView {
  const priceNative = finitePositive(input.priceNative) ? input.priceNative : null;
  const quotePriceUsd = finitePositive(input.quotePriceUsd) ? input.quotePriceUsd : null;
  return {
    poolAddress: input.poolAddress,
    priceNative,
    tvlUsd: finiteNonNegativeOrNull(input.tvlUsd),
    fees24hUsd: finiteNonNegativeOrNull(input.fees24hUsd),
    volume24hUsd: finiteNonNegativeOrNull(input.volume24hUsd),
    feeAprPct: finiteNumberOrNull(input.feeAprPct),
    poolAgeHours: finiteNonNegativeOrNull(input.poolAgeHours),
    quotePriceUsd,
  };
}

/**
 * Value in token-B terms for 1 unit of liquidity in a constant-liquidity
 * CLMM position spanning [lowerPrice, upperPrice] at `price` (tokenB per
 * tokenA). Standard concentrated-liquidity piecewise formula.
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

function hasValidLpValueInputs(params: ClmmLpValueParams): boolean {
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
 * Simulated concentrated-LP USD mark, normalized so the entry price values the
 * position at exactly `depositedUsd`. Invalid inputs fall back to the cost
 * basis (never NaN/negative).
 */
export function computeClmmLpValueUsd(params: ClmmLpValueParams): number {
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
export function computeClmmFeeShare(params: ClmmFeeShareParams): number {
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

/** Inclusive price-in-range predicate for a CLMM paper range. */
export function isClmmPriceInRange(
  currentPrice: number | null | undefined,
  lowerPrice: number | null | undefined,
  upperPrice: number | null | undefined,
): boolean {
  return (
    finitePositive(currentPrice) &&
    finitePositive(lowerPrice) &&
    finitePositive(upperPrice) &&
    lowerPrice < upperPrice &&
    currentPrice >= lowerPrice &&
    currentPrice <= upperPrice
  );
}

function hasValidAccrualWindow(params: ClmmPaperFeeAccrualParams): boolean {
  return (
    Number.isFinite(params.elapsedMs) &&
    Number.isFinite(params.refreshIntervalMs) &&
    params.elapsedMs > 0 &&
    params.refreshIntervalMs > 0
  );
}

/**
 * One refresh interval of paper fee accrual while price is inside the range.
 * Elapsed time is capped at 2× the refresh interval (same anti-lump guard as
 * Meteora paper accrual). Out-of-range, missing fee/TVL, or invalid elapsed
 * windows accrue 0 — never fabricate.
 */
export function computeClmmPaperFeeAccrual(params: ClmmPaperFeeAccrualParams): number {
  if (
    !finitePositive(params.fees24hUsd) ||
    !finitePositive(params.poolTvlUsd) ||
    !isClmmPriceInRange(params.currentPrice, params.lowerPrice, params.upperPrice) ||
    !hasValidAccrualWindow(params)
  ) {
    return 0;
  }
  const windowMs = Math.min(params.elapsedMs, 2 * params.refreshIntervalMs);
  const share = computeClmmFeeShare(params);
  if (!(share > 0)) return 0;
  const accrual = params.fees24hUsd * share * (windowMs / DAY_MS);
  return Number.isFinite(accrual) && accrual > 0 ? accrual : 0;
}

export interface ClmmPriceBand {
  readonly lowerPrice: number;
  readonly upperPrice: number;
}

/** Symmetric percentage price band around an entry price; null when invalid. */
export function priceBandAround(
  price: number | null | undefined,
  halfWidthPct: number | null | undefined,
): ClmmPriceBand | null {
  if (!finitePositive(price) || !finitePositive(halfWidthPct) || halfWidthPct >= 1) return null;
  const lowerPrice = price * (1 - halfWidthPct);
  const upperPrice = price * (1 + halfWidthPct);
  if (!(lowerPrice > 0) || !(upperPrice > lowerPrice) || !Number.isFinite(upperPrice)) {
    return null;
  }
  return { lowerPrice, upperPrice };
}

function isValidTokenDecimals(decimals: number | null | undefined): decimals is number {
  return decimals !== null && decimals !== undefined && Number.isInteger(decimals) && decimals >= 0;
}

function atomicPriceScale(
  decimalsX: number | null | undefined,
  decimalsY: number | null | undefined,
): number | null {
  if (!isValidTokenDecimals(decimalsX) || !isValidTokenDecimals(decimalsY)) return null;
  // Human price = atomic price × 10^(decimalsX − decimalsY); tickFromPrice
  // expects the atomic tokenY/tokenX ratio.
  const scale = 10 ** (decimalsX - decimalsY);
  return Number.isFinite(scale) && scale > 0 ? scale : null;
}

export interface ClmmTickRangeInput {
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly tickSpacing: number | null | undefined;
  readonly decimalsX: number | null | undefined;
  readonly decimalsY: number | null | undefined;
}

export interface ClmmTickRange {
  readonly lowerTick: number;
  readonly upperTick: number;
}

/**
 * Spacing-aligned tick bounds enclosing a human-price band. Pure display /
 * transparency geometry for the paper lane (the simulation marks off the
 * price band); invalid decimals/spacing/prices fail closed to null.
 */
export function alignedTickRangeForPriceBand(input: ClmmTickRangeInput): ClmmTickRange | null {
  if (
    !finitePositive(input.tickSpacing) ||
    !finitePositive(input.lowerPrice) ||
    !finitePositive(input.upperPrice) ||
    input.lowerPrice >= input.upperPrice
  ) {
    return null;
  }
  const atomicScale = atomicPriceScale(input.decimalsX, input.decimalsY);
  if (atomicScale === null) return null;
  const lower = tickFromPrice(input.lowerPrice / atomicScale);
  const upper = tickFromPrice(input.upperPrice / atomicScale);
  if (lower === null || upper === null) return null;
  const aligned = alignTickRange({
    tickSpacing: input.tickSpacing,
    lowerTick: lower,
    upperTick: upper,
  });
  if (aligned === null) return null;
  return { lowerTick: aligned.lowerTick, upperTick: aligned.upperTick };
}

/** Common admission floors for a normalized CLMM observation. */
export function meetsClmmPaperMarketFloors(
  view: Pick<ClmmPaperObservationView, "tvlUsd" | "volume24hUsd" | "feeAprPct" | "poolAgeHours">,
  config: Pick<ClmmPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
): boolean {
  return (
    view.tvlUsd !== null &&
    view.tvlUsd >= config.minTvlUsd &&
    view.volume24hUsd !== null &&
    view.volume24hUsd > 0 &&
    view.feeAprPct !== null &&
    view.feeAprPct >= config.minFeeAprPct &&
    view.poolAgeHours !== null &&
    view.poolAgeHours >= config.minPoolAgeHours
  );
}

/**
 * Paper exit decision for an existing open position using its already-updated
 * mark/fees. Precedence: stop-loss → take-profit → timebox. Realized PnL
 * subtracts the modeled paper close costs.
 */
export function evaluateClmmPaperExit<TPosition extends ClmmPaperPositionBase>(
  position: TPosition,
  now: number,
  config: Pick<ClmmPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs">,
): ClmmPaperExitDecision | null {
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
  const reason: ClmmPaperExitDecision["reason"] | null =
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
    ...CLMM_PAPER_CLOSE_COST_MODEL,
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

interface UpdatedOpenPosition<TPosition extends ClmmPaperPositionBase> {
  readonly active?: TPosition;
  readonly closed?: TPosition;
  readonly closedSummary?: ClmmPaperClosedSummary;
}

function buildClosedOutcome<TPosition extends ClmmPaperPositionBase>(
  position: TPosition,
  exit: ClmmPaperExitDecision,
  now: number,
): UpdatedOpenPosition<TPosition> {
  const closed: TPosition = {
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

function closeIfDue<TPosition extends ClmmPaperPositionBase>(
  position: TPosition,
  now: number,
  config: ClmmPaperConfig,
): UpdatedOpenPosition<TPosition> | null {
  const exit = evaluateClmmPaperExit(position, now, config);
  return exit === null ? null : buildClosedOutcome(position, exit, now);
}

function updateOpenPosition<TObservation, TPosition extends ClmmPaperPositionBase>(
  position: TPosition,
  observation: TObservation | undefined,
  view: ClmmPaperObservationView | null,
  now: number,
  config: ClmmPaperConfig,
): UpdatedOpenPosition<TPosition> | null {
  if (position.closedAt !== null) return null;
  const currentPrice = view?.priceNative ?? null;
  if (observation === undefined || view === null || !finitePositive(currentPrice)) {
    // A missing/unpriced observation must not disable exits forever: a
    // paper position still timebox-closes at its last stored mark/fees so
    // it cannot lock a slot and virtual cash indefinitely.
    return closeIfDue(position, now, config);
  }
  const elapsedMs = Math.max(now - position.lastAccruedAt, 0);
  const accrualUsd = computeClmmPaperFeeAccrual({
    fees24hUsd: view.fees24hUsd ?? 0,
    poolTvlUsd: view.tvlUsd ?? 0,
    positionSizeUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    elapsedMs,
    refreshIntervalMs: config.refreshIntervalMs,
  });
  const currentValueUsd = computeClmmLpValueUsd({
    depositedUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    entryQuotePriceUsd: position.entryQuotePriceUsd,
    currentQuotePriceUsd: view.quotePriceUsd,
  });
  const updated: TPosition = {
    ...position,
    currentValueUsd,
    cumulativeFeesUsd: finiteNonNegative(position.cumulativeFeesUsd) + accrualUsd,
    lastAccruedAt: now,
  };
  const exit = evaluateClmmPaperExit(updated, now, config);
  return exit === null ? { active: updated } : buildClosedOutcome(updated, exit, now);
}

function remainingOpenPositions<TPosition extends ClmmPaperPositionBase>(
  positions: ReadonlyArray<TPosition>,
  closedIds: ReadonlySet<string>,
): ReadonlyArray<TPosition> {
  return positions.filter(
    (position) => position.closedAt === null && !closedIds.has(position.positionId),
  );
}

function rankCandidates<TObservation, TPosition extends ClmmPaperPositionBase>(
  observations: ReadonlyArray<TObservation>,
  excludedPools: ReadonlySet<string>,
  config: ClmmPaperConfig,
  adapter: ClmmPaperLaneAdapter<TObservation, TPosition>,
): ReadonlyArray<TObservation> {
  return observations
    .filter((observation) => {
      const view = adapter.viewObservation(observation);
      return !excludedPools.has(view.poolAddress) && adapter.isCandidate(observation, config);
    })
    .slice()
    .sort((a, b) => {
      const aView = adapter.viewObservation(a);
      const bView = adapter.viewObservation(b);
      return (
        (bView.feeAprPct ?? 0) - (aView.feeAprPct ?? 0) ||
        (bView.tvlUsd ?? 0) - (aView.tvlUsd ?? 0) ||
        aView.poolAddress.localeCompare(bView.poolAddress)
      );
    });
}

function sumClosedRealized<TPosition extends ClmmPaperPositionBase>(
  positions: ReadonlyArray<TPosition>,
): number {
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

interface AdvancedPaperBook<TPosition extends ClmmPaperPositionBase> {
  readonly activeUpdates: ReadonlyArray<TPosition>;
  readonly closedPositions: ReadonlyArray<TPosition>;
  readonly closed: ReadonlyArray<ClmmPaperClosedSummary>;
  readonly closedIds: ReadonlySet<string>;
  readonly closedPools: ReadonlySet<string>;
}

function advanceOpenPositionBook<TObservation, TPosition extends ClmmPaperPositionBase>(
  positions: ReadonlyArray<TPosition>,
  observationByPool: ReadonlyMap<string, TObservation>,
  now: number,
  config: ClmmPaperConfig,
  adapter: ClmmPaperLaneAdapter<TObservation, TPosition>,
): AdvancedPaperBook<TPosition> {
  const activeUpdates: TPosition[] = [];
  const closedPositions: TPosition[] = [];
  const closed: ClmmPaperClosedSummary[] = [];
  const closedIds = new Set<string>();
  const closedPools = new Set<string>();
  for (const position of positions) {
    if (position.closedAt !== null) continue;
    const observation = observationByPool.get(position.poolAddress);
    const view = observation === undefined ? null : adapter.viewObservation(observation);
    const updated = updateOpenPosition(position, observation, view, now, config);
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

function computePaperEntryCapacity<TPosition extends ClmmPaperPositionBase>(
  positions: ReadonlyArray<TPosition>,
  book: AdvancedPaperBook<TPosition>,
  config: ClmmPaperConfig,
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

function openPaperCandidates<TObservation, TPosition extends ClmmPaperPositionBase>(
  observations: ReadonlyArray<TObservation>,
  excludedPools: ReadonlySet<string>,
  config: ClmmPaperConfig,
  now: number,
  capacity: PaperEntryCapacity,
  makePositionId: (poolAddress: string) => string,
  adapter: ClmmPaperLaneAdapter<TObservation, TPosition>,
): ReadonlyArray<TPosition> {
  const opened: TPosition[] = [];
  let slots = capacity.slots;
  let availableCashUsd = capacity.availableCashUsd;
  for (const observation of rankCandidates(observations, excludedPools, config, adapter)) {
    if (slots <= 0 || availableCashUsd < config.entrySizeUsd) break;
    const view = adapter.viewObservation(observation);
    const created = adapter.buildPosition(observation, view, config, now, makePositionId);
    if (created === null) continue;
    opened.push(created);
    slots -= 1;
    availableCashUsd -= created.depositedUsd;
  }
  return opened;
}

/**
 * Advance a paper-only CLMM book by one refresh: mark/accrue/exits for open
 * positions, then open qualified candidates while slots and virtual cash
 * remain. Pure: returns rows to persist; the caller owns DB writes/logging.
 */
export function evaluateClmmPaperLane<TObservation, TPosition extends ClmmPaperPositionBase>(
  input: ClmmPaperLaneInput<TObservation, TPosition>,
): ClmmPaperLaneChanges<TPosition> {
  const { now, config, positions, observations, makePositionId, adapter } = input;
  const observationByPool = new Map<string, TObservation>(
    observations.map((observation) => [
      adapter.viewObservation(observation).poolAddress,
      observation,
    ]),
  );
  const uniqueObservations = [...observationByPool.values()];
  const book = advanceOpenPositionBook(positions, observationByPool, now, config, adapter);
  const capacity = computePaperEntryCapacity(positions, book, config);
  const excludedPools = new Set([...capacity.openPools, ...book.closedPools]);
  const openedPositions = openPaperCandidates(
    uniqueObservations,
    excludedPools,
    config,
    now,
    capacity,
    makePositionId,
    adapter,
  );
  return {
    activeUpdates: book.activeUpdates,
    closedPositions: book.closedPositions,
    openedPositions,
    closed: book.closed,
  };
}

export function summarizeClmmPaperBook<TPosition extends ClmmPaperPositionBase>(
  positions: ReadonlyArray<TPosition>,
): ClmmPaperBookSummary {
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
