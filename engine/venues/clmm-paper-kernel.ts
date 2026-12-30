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
import { alignTickRange, priceFromTick, tickFromPrice } from "../venue-math.js";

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
  /**
   * Per-pool re-entry cooldown after a losing/unpriced/stop-loss close (ms).
   * Default 0 = off. Non-finite/negative values stay inert.
   */
  readonly lossCooldownMs?: number;
  /**
   * Trailing take-profit activation gain fraction above deposited basis.
   * Default 0 = off; armed only when BOTH trailing fields are finite in
   * `(0, 1)` with `trailingTpDropPct < trailingTpActivationPct`.
   */
  readonly trailingTpActivationPct?: number;
  /** Pullback fraction from the peak gain at which trailing take-profit exits. */
  readonly trailingTpDropPct?: number;
}

interface ClmmLpValueParams {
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

interface ClmmFeeShareParams {
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  readonly entryPrice: number;
  readonly lowerPrice: number;
  readonly upperPrice: number;
}

interface ClmmPaperFeeAccrualParams extends ClmmFeeShareParams {
  readonly fees24hUsd: number;
  readonly currentPrice: number;
  readonly elapsedMs: number;
  readonly refreshIntervalMs: number;
}

interface ClmmPaperExitDecision {
  readonly reason: "stop-loss" | "take-profit" | "trailing-take-profit" | "timebox";
  readonly realizedPnlUsd: number;
  readonly closeCostsUsd: number;
  /** Live entry overhead debited in addition to close costs (0 for venues without it). */
  readonly entryOverheadUsd: number;
}

interface ClmmPaperPositionBase {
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
  /**
   * Persisted equity high-water mark (net of entry overhead) used by trailing
   * take-profit. Null/absent on legacy rows or before the first mark tick.
   */
  readonly peakEquityUsd?: number | null;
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
  /**
   * Measured conservative daily fees (minimum across the venue's fee windows).
   * Present only when the provider published windowed prints; consumers that
   * want honest measured accrual read it instead of the modeled `fees24hUsd`.
   */
  readonly stableDailyFeesUsd?: number | null;
  /** Sort key for candidate ranking (measured stable APR when known). */
  readonly rankAprPct?: number | null;
}

interface ClmmPaperObservationInput {
  readonly poolAddress: string;
  readonly priceNative?: number | null | undefined;
  readonly tvlUsd?: number | null | undefined;
  readonly fees24hUsd?: number | null | undefined;
  readonly volume24hUsd?: number | null | undefined;
  readonly feeAprPct?: number | null | undefined;
  readonly poolAgeHours?: number | null | undefined;
  readonly quotePriceUsd?: number | null | undefined;
  readonly stableDailyFeesUsd?: number | null | undefined;
  readonly rankAprPct?: number | null | undefined;
}

interface ClmmPaperClosedSummary {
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
  /** Candidate pools rejected before entry with an explicit gate reason. */
  readonly admissionSkips: ReadonlyArray<{
    readonly poolAddress: string;
    readonly reason: "loss-cooldown";
  }>;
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
  /**
   * Lane-specific mark (`currentPrice` is a positive finite observation price).
   * Omitted = the shared two-sided concentrated-LP mark. Position shapes the
   * shared mark cannot represent (a below-market quote-only bid ladder) supply
   * their own exact valuation here.
   */
  readonly markValueUsd?: (
    position: TPosition,
    view: ClmmPaperObservationView,
    currentPrice: number,
  ) => number;
  /**
   * Lane-specific in-range fee accrual. Omitted = the shared concentrated
   * share (`computeClmmPaperFeeAccrual`). Honest lanes that refuse the
   * concentration model supply a measured flat-share accrual here.
   */
  readonly feeAccrualUsd?: (
    position: TPosition,
    view: ClmmPaperObservationView,
    config: ClmmPaperConfig,
    currentPrice: number,
    elapsedMs: number,
  ) => number;
  /**
   * Live entry overhead debited from realized PnL at close (0 when omitted).
   * Venues that pay a measurable entry cost (DLMM Pro rent/fees) report it
   * here so paper closes experience the same cost hurdle as live.
   */
  readonly entryOverheadUsd?: (position: TPosition) => number;
  /**
   * Optional max-hold predicate override (DLMM Pro paper evaluates the
   * timebox comparison in the Blood `clmm_timebox_hit` kernel). Omitted = the
   * lane-local `now − openedAt ≥ maxHoldMs` comparison.
   */
  readonly timeboxDue?: (
    position: TPosition,
    now: number,
    config: ClmmPaperConfig,
  ) => boolean | undefined;
}

interface ClmmPaperLaneInput<TObservation, TPosition extends ClmmPaperPositionBase> {
  readonly now: number;
  readonly config: ClmmPaperConfig;
  readonly positions: ReadonlyArray<TPosition>;
  readonly observations: ReadonlyArray<TObservation>;
  readonly makePositionId: (poolAddress: string) => string;
  readonly adapter: ClmmPaperLaneAdapter<TObservation, TPosition>;
}

interface ClmmPaperConfigValues {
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
  readonly lossCooldownMs?: number | undefined;
  readonly trailingTpActivationPct?: number | undefined;
  readonly trailingTpDropPct?: number | undefined;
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

/** Optional non-negative config value; non-finite/negative values stay inert (0). */
function optionalFiniteNonNegative(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : 0;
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
    lossCooldownMs: optionalFiniteNonNegative(values.lossCooldownMs),
    trailingTpActivationPct: optionalFiniteNonNegative(values.trailingTpActivationPct),
    trailingTpDropPct: optionalFiniteNonNegative(values.trailingTpDropPct),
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
  const stableDailyFeesUsd = finiteNonNegativeOrNull(input.stableDailyFeesUsd);
  const rankAprPct = finiteNumberOrNull(input.rankAprPct);
  const baseView: ClmmPaperObservationView = {
    poolAddress: input.poolAddress,
    priceNative,
    tvlUsd: finiteNonNegativeOrNull(input.tvlUsd),
    fees24hUsd: finiteNonNegativeOrNull(input.fees24hUsd),
    volume24hUsd: finiteNonNegativeOrNull(input.volume24hUsd),
    feeAprPct: finiteNumberOrNull(input.feeAprPct),
    poolAgeHours: finiteNonNegativeOrNull(input.poolAgeHours),
    quotePriceUsd,
  };
  const withStable = stableDailyFeesUsd === null ? baseView : { ...baseView, stableDailyFeesUsd };
  return rankAprPct === null ? withStable : { ...withStable, rankAprPct };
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

interface ClmmSingleSidedYValueParams {
  readonly depositedUsd: number;
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly currentPrice: number;
  readonly entryQuotePriceUsd?: number | null | undefined;
  readonly currentQuotePriceUsd?: number | null | undefined;
}

/**
 * Exact mark for a 100% quote-token (Y) position spanning `[lower, upper]`,
 * the shape a below-market single-sided-Y bid ladder starts in.
 *
 * At or above `upperPrice` the position is 100% Y (a quote-only bid waiting
 * for a dip): value = deposited, zero IL, no fee-bearing inventory. Inside the
 * range the standard CLMM curve converts Y into X as price falls; below
 * `lowerPrice` the position is 100% X and takes the full downside. Values are
 * normalized so the deposit (one unit of Y at the entry price) equals
 * `depositedUsd`. Invalid inputs fall back to the cost basis.
 */
export function computeClmmSingleSidedYValueUsd(params: ClmmSingleSidedYValueParams): number {
  const { depositedUsd, lowerPrice, upperPrice, currentPrice } = params;
  if (
    !allFinitePositive([depositedUsd, lowerPrice, upperPrice, currentPrice]) ||
    lowerPrice >= upperPrice
  ) {
    return finiteNonNegative(depositedUsd);
  }
  const sqrtLower = Math.sqrt(lowerPrice);
  const sqrtUpper = Math.sqrt(upperPrice);
  const liquiditySpan = sqrtUpper - sqrtLower;
  if (!(liquiditySpan > 0)) return finiteNonNegative(depositedUsd);
  // One unit of liquidity holds exactly `liquiditySpan` quote tokens at the
  // band's upper edge, so the per-deposit liquidity is 1/span and the mark is
  // the standard value-per-liquidity formula normalized by that span.
  const valuePerQuote = clmmValuePerLiquidity(currentPrice, lowerPrice, upperPrice) / liquiditySpan;
  if (!Number.isFinite(valuePerQuote) || valuePerQuote < 0) {
    return finiteNonNegative(depositedUsd);
  }
  const value =
    depositedUsd *
    valuePerQuote *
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

/**
 * Tick-grid in-range predicate: the active tick is in range when
 * `lower <= tick < upper` (upper EXCLUSIVE). A price exactly at the upper
 * bound means the active tick sits at/above the band — the live position is
 * out of range and earns nothing — so honest measured accrual uses this
 * predicate, never the inclusive display predicate above.
 */
function isClmmPriceInRangeUpperExclusive(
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
    currentPrice < upperPrice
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

/**
 * The same in-range accrual at the honest flat TVL share
 * (`min(positionSizeUsd / poolTvlUsd, 1)`) — no range-concentration multiplier.
 * Used by lanes whose live counterpart pays measured per-bin fees rather than
 * a fabricated concentrated share. Out-of-range, missing fee/TVL, or invalid
 * elapsed windows accrue 0.
 */
export function computeClmmPaperFlatFeeAccrual(params: ClmmPaperFeeAccrualParams): number {
  if (
    !finitePositive(params.fees24hUsd) ||
    !finitePositive(params.poolTvlUsd) ||
    !finitePositive(params.positionSizeUsd) ||
    !isClmmPriceInRangeUpperExclusive(params.currentPrice, params.lowerPrice, params.upperPrice) ||
    !hasValidAccrualWindow(params)
  ) {
    return 0;
  }
  const share = Math.min(params.positionSizeUsd / params.poolTvlUsd, 1);
  if (!(share > 0)) return 0;
  const windowMs = Math.min(params.elapsedMs, 2 * params.refreshIntervalMs);
  const accrual = params.fees24hUsd * share * (windowMs / DAY_MS);
  return Number.isFinite(accrual) && accrual > 0 ? accrual : 0;
}

interface ClmmPriceBand {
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

interface ClmmTickRangeInput {
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly tickSpacing: number | null | undefined;
  readonly decimalsX: number | null | undefined;
  readonly decimalsY: number | null | undefined;
}

interface ClmmTickRange {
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

/**
 * DLMM Pro program tick bounds (`MIN_TICK_ID` / `MAX_TICK_ID` in the pinned
 * SDK port). Mirrored here so a paper only-bid band can never claim a tick the
 * live program would refuse.
 */
const DLMM_PRO_MIN_TICK_ID = -443_636;
const DLMM_PRO_MAX_TICK_ID = 443_636;

interface ClmmBelowMarketRangeInput {
  readonly priceNative: number;
  readonly currentTick: number;
  readonly tickSpacing: number;
  readonly halfWidthPct: number;
  readonly decimalsX: number | null | undefined;
  readonly decimalsY: number | null | undefined;
}

/** Spacing-aligned below-market band plus the human prices its ticks encode. */
export interface ClmmBelowMarketRange {
  readonly lowerTick: number;
  readonly upperTick: number;
  readonly lowerPrice: number;
  readonly upperPrice: number;
}

function programAlignedTickBounds(
  tickSpacing: number,
): { readonly minTick: number; readonly maxTick: number } | null {
  if (!Number.isSafeInteger(tickSpacing) || tickSpacing <= 0) return null;
  const minTick = Math.ceil(DLMM_PRO_MIN_TICK_ID / tickSpacing) * tickSpacing;
  const maxTick = Math.floor(DLMM_PRO_MAX_TICK_ID / tickSpacing) * tickSpacing;
  return Number.isSafeInteger(minTick) && Number.isSafeInteger(maxTick)
    ? { minTick, maxTick }
    : null;
}

function alignedDownTick(tick: number, tickSpacing: number): number | null {
  if (!Number.isSafeInteger(tick)) return null;
  const aligned = Math.floor(tick / tickSpacing) * tickSpacing;
  return Number.isSafeInteger(aligned) ? aligned : null;
}

function humanPriceFromTick(
  tick: number,
  decimalsX: number | null | undefined,
  decimalsY: number | null | undefined,
): number | null {
  const atomic = priceFromTick(tick);
  if (atomic === null) return null;
  const scale = atomicPriceScale(decimalsX, decimalsY);
  if (scale === null) return null;
  const price = atomic * scale;
  return Number.isFinite(price) && price > 0 ? price : null;
}

/**
 * Spacing-aligned range STRICTLY BELOW the active tick, the geometry a
 * SOL-funded single-sided quote (Y) bid ladder opens in — the same shape the
 * live DLMM Pro cycle uses (`belowMarketSingleSidedYRange` in
 * `engine/dlmm-pro-live-cycle.ts`, owned in parallel; keep the two in step).
 *
 * The upper bound is the last full spacing step below the active tick, so the
 * position starts out-of-range ABOVE (100% quote, $0 fees) and only fills as
 * price dips. The band keeps the straddling entry's full tick width, placed
 * downward from that upper bound. Requires finite positive input, integer
 * spacing/active tick, known decimals, and a valid tick band. Null otherwise.
 */
export function belowMarketQuoteRange(
  input: ClmmBelowMarketRangeInput,
): ClmmBelowMarketRange | null {
  const ticks = belowMarketTickBounds(input);
  if (ticks === null) return null;
  const lowerPrice = humanPriceFromTick(ticks.lowerTick, input.decimalsX, input.decimalsY);
  const upperPrice = humanPriceFromTick(ticks.upperTick, input.decimalsX, input.decimalsY);
  if (lowerPrice === null || upperPrice === null || !(lowerPrice < upperPrice)) return null;
  return { ...ticks, lowerPrice, upperPrice };
}

interface ClmmBelowMarketTickBounds {
  readonly lowerTick: number;
  readonly upperTick: number;
}

function alignedStraddleTicks(input: ClmmBelowMarketRangeInput): ClmmBelowMarketTickBounds | null {
  const band = priceBandAround(input.priceNative, input.halfWidthPct);
  if (band === null) return null;
  return alignedTickRangeForPriceBand({
    ...band,
    tickSpacing: input.tickSpacing,
    decimalsX: input.decimalsX,
    decimalsY: input.decimalsY,
  });
}

function belowMarketLowerTick(
  upperTick: number,
  widthTicks: number,
  bounds: { readonly minTick: number; readonly maxTick: number },
): number | null {
  if (upperTick > bounds.maxTick || upperTick <= bounds.minTick) return null;
  const lowerTick = Math.max(upperTick - widthTicks, bounds.minTick);
  if (!Number.isSafeInteger(lowerTick) || !(lowerTick < upperTick)) return null;
  return lowerTick;
}

function belowMarketTickBounds(input: ClmmBelowMarketRangeInput): ClmmBelowMarketTickBounds | null {
  if (!Number.isSafeInteger(input.currentTick)) return null;
  const bounds = programAlignedTickBounds(input.tickSpacing);
  if (bounds === null) return null;
  const activeAligned = alignedDownTick(input.currentTick, input.tickSpacing);
  if (activeAligned === null) return null;
  const straddle = alignedStraddleTicks(input);
  if (straddle === null) return null;
  const widthTicks = straddle.upperTick - straddle.lowerTick;
  if (!Number.isSafeInteger(widthTicks) || widthTicks <= 0) return null;
  const upperTick = activeAligned - input.tickSpacing;
  const lowerTick = belowMarketLowerTick(upperTick, widthTicks, bounds);
  if (lowerTick === null) return null;
  return { lowerTick, upperTick };
}

interface TrailingTpBand {
  readonly activationPct: number;
  readonly dropPct: number;
}

/**
 * Validated trailing take-profit band: BOTH fractions must be finite in
 * `(0, 1)` with `drop < activation`. Anything else stays inert (fail-closed).
 */
function trailingTpBand(
  config: Pick<ClmmPaperConfig, "trailingTpActivationPct" | "trailingTpDropPct">,
): TrailingTpBand | null {
  const activationPct = config.trailingTpActivationPct;
  const dropPct = config.trailingTpDropPct;
  if (activationPct === undefined || dropPct === undefined) return null;
  if (!Number.isFinite(activationPct) || !Number.isFinite(dropPct)) return null;
  if (!(activationPct > 0 && activationPct < 1)) return null;
  if (!(dropPct > 0 && dropPct < 1)) return null;
  if (!(dropPct < activationPct)) return null;
  return { activationPct, dropPct };
}

/**
 * Monotonic equity high-water mark: only finite positive observations update
 * it, and the previous peak (or the deposited basis on the first tick) is the
 * floor. Non-finite/non-positive equity keeps the prior floor untouched.
 */
function resolvePeakEquityUsd(
  previousPeakUsd: number | null | undefined,
  depositedUsd: number,
  equityUsd: number,
): number | null {
  const previous = finitePositive(previousPeakUsd)
    ? previousPeakUsd
    : finitePositive(depositedUsd)
      ? depositedUsd
      : null;
  if (!Number.isFinite(equityUsd) || equityUsd <= 0) return previous;
  return previous === null ? equityUsd : Math.max(previous, equityUsd);
}

/** Persist the mark's updated high-water mark on the position row. */
function withPeakEquity<TPosition extends ClmmPaperPositionBase>(
  position: TPosition,
  entryOverheadUsd: number,
): TPosition {
  const overheadUsd = finitePositive(entryOverheadUsd) ? entryOverheadUsd : 0;
  const equityUsd =
    finiteNonNegative(position.currentValueUsd) +
    finiteNonNegative(position.cumulativeFeesUsd) -
    overheadUsd;
  const peakEquityUsd = resolvePeakEquityUsd(
    position.peakEquityUsd,
    position.depositedUsd,
    equityUsd,
  );
  return { ...position, peakEquityUsd };
}

/** Common admission floors for a normalized CLMM observation. */
interface ClmmPaperExitReasonInput {
  readonly equityUsd: number;
  /** Equity net of entry overhead (trailing take-profit basis). */
  readonly trailingEquityUsd: number;
  readonly peakEquityUsd: number | null;
  readonly depositedUsd: number;
  readonly ageMs: number;
  readonly toleranceUsd: number;
  readonly config: Pick<
    ClmmPaperConfig,
    "takeProfitPct" | "stopLossPct" | "maxHoldMs" | "trailingTpActivationPct" | "trailingTpDropPct"
  >;
  readonly timeboxDue?: boolean | undefined;
}

function trailingTpExitDue(input: ClmmPaperExitReasonInput): boolean {
  const trail = trailingTpBand(input.config);
  if (trail === null || input.peakEquityUsd === null || !finitePositive(input.depositedUsd)) {
    return false;
  }
  const peakGainPct = (input.peakEquityUsd - input.depositedUsd) / input.depositedUsd;
  const currentGainPct = (input.trailingEquityUsd - input.depositedUsd) / input.depositedUsd;
  if (!Number.isFinite(peakGainPct) || !Number.isFinite(currentGainPct)) return false;
  const pctTolerance =
    Number.EPSILON * 8 * Math.max(1, Math.abs(peakGainPct), Math.abs(currentGainPct));
  return (
    peakGainPct >= trail.activationPct - pctTolerance &&
    peakGainPct - currentGainPct >= trail.dropPct - pctTolerance
  );
}

function clmmPaperExitReason(
  input: ClmmPaperExitReasonInput,
): ClmmPaperExitDecision["reason"] | null {
  const stopLossThreshold = input.depositedUsd * (1 - input.config.stopLossPct);
  const takeProfitThreshold = input.depositedUsd * (1 + input.config.takeProfitPct);
  // Sovereignty: capital-protection stop-loss first, then the fixed target,
  // then the trailing profit lock, then the timebox.
  if (input.equityUsd <= stopLossThreshold + input.toleranceUsd) return "stop-loss";
  if (input.equityUsd >= takeProfitThreshold - input.toleranceUsd) return "take-profit";
  if (trailingTpExitDue(input)) return "trailing-take-profit";
  const timeboxDue =
    input.timeboxDue !== undefined ? input.timeboxDue : input.ageMs >= input.config.maxHoldMs;
  return timeboxDue ? "timebox" : null;
}

/**
 * Paper exit decision for an existing open position using its already-updated
 * mark/fees. Precedence: stop-loss → take-profit → trailing-take-profit →
 * timebox. Realized PnL subtracts the modeled paper close costs and any lane
 * entry overhead (`entryOverheadUsd`, 0 for venues that charge none).
 */
export function evaluateClmmPaperExit<TPosition extends ClmmPaperPositionBase>(
  position: TPosition,
  now: number,
  config: Pick<
    ClmmPaperConfig,
    "takeProfitPct" | "stopLossPct" | "maxHoldMs" | "trailingTpActivationPct" | "trailingTpDropPct"
  >,
  entryOverheadUsd: number | null | undefined = 0,
  timeboxDue?: boolean,
): ClmmPaperExitDecision | null {
  if (position.closedAt !== null || !finitePositive(position.depositedUsd)) return null;
  if (!Number.isFinite(now) || !Number.isFinite(position.openedAt)) return null;
  const equityUsd =
    finiteNonNegative(position.currentValueUsd) + finiteNonNegative(position.cumulativeFeesUsd);
  const depositedUsd = position.depositedUsd;
  const ageMs = Math.max(now - position.openedAt, 0);
  const toleranceUsd =
    Number.EPSILON * 8 * Math.max(1, Math.abs(depositedUsd), Math.abs(equityUsd));
  const overheadUsd = finitePositive(entryOverheadUsd) ? entryOverheadUsd : 0;
  const trailingEquityUsd = equityUsd - overheadUsd;
  const peakEquityUsd = resolvePeakEquityUsd(
    position.peakEquityUsd,
    depositedUsd,
    trailingEquityUsd,
  );
  const reason = clmmPaperExitReason({
    equityUsd,
    trailingEquityUsd,
    peakEquityUsd,
    depositedUsd,
    ageMs,
    toleranceUsd,
    config,
    timeboxDue,
  });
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
    entryOverheadUsd: overheadUsd,
    realizedPnlUsd: grossRealizedUsd - closeCostsUsd - overheadUsd,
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

function closeIfDue<TObservation, TPosition extends ClmmPaperPositionBase>(
  position: TPosition,
  now: number,
  config: ClmmPaperConfig,
  adapter: ClmmPaperLaneAdapter<TObservation, TPosition>,
): UpdatedOpenPosition<TPosition> | null {
  const overheadUsd = adapter.entryOverheadUsd?.(position) ?? 0;
  const marked = withPeakEquity(position, overheadUsd);
  const exit = evaluateClmmPaperExit(
    marked,
    now,
    config,
    overheadUsd,
    adapter.timeboxDue?.(marked, now, config),
  );
  return exit === null ? null : buildClosedOutcome(marked, exit, now);
}

function resolvePaperMarkUsd<TObservation, TPosition extends ClmmPaperPositionBase>(
  position: TPosition,
  view: ClmmPaperObservationView,
  currentPrice: number,
  adapter: ClmmPaperLaneAdapter<TObservation, TPosition>,
): number {
  const defaultMarkUsd = computeClmmLpValueUsd({
    depositedUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    entryQuotePriceUsd: position.entryQuotePriceUsd,
    currentQuotePriceUsd: view.quotePriceUsd,
  });
  const laneMarkUsd = adapter.markValueUsd?.(position, view, currentPrice);
  return laneMarkUsd !== undefined && Number.isFinite(laneMarkUsd) && laneMarkUsd >= 0
    ? laneMarkUsd
    : defaultMarkUsd;
}

function resolvePaperAccrualUsd<TObservation, TPosition extends ClmmPaperPositionBase>(
  position: TPosition,
  view: ClmmPaperObservationView,
  config: ClmmPaperConfig,
  currentPrice: number,
  elapsedMs: number,
  adapter: ClmmPaperLaneAdapter<TObservation, TPosition>,
): number {
  const defaultAccrualUsd = computeClmmPaperFeeAccrual({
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
  const laneAccrualUsd = adapter.feeAccrualUsd?.(position, view, config, currentPrice, elapsedMs);
  return laneAccrualUsd !== undefined && Number.isFinite(laneAccrualUsd)
    ? Math.max(laneAccrualUsd, 0)
    : defaultAccrualUsd;
}

// oxlint-disable-next-line complexity -- shared lifecycle branch for missing views and lane hooks.
function updateOpenPosition<TObservation, TPosition extends ClmmPaperPositionBase>(
  position: TPosition,
  observation: TObservation | undefined,
  view: ClmmPaperObservationView | null,
  now: number,
  config: ClmmPaperConfig,
  adapter: ClmmPaperLaneAdapter<TObservation, TPosition>,
): UpdatedOpenPosition<TPosition> | null {
  if (position.closedAt !== null) return null;
  const currentPrice = view?.priceNative ?? null;
  if (observation === undefined || view === null || !finitePositive(currentPrice)) {
    // A missing/unpriced observation must not disable exits forever: a
    // paper position still timebox-closes at its last stored mark/fees so
    // it cannot lock a slot and virtual cash indefinitely.
    return closeIfDue(position, now, config, adapter);
  }
  const elapsedMs = Math.max(now - position.lastAccruedAt, 0);
  const accrualUsd = resolvePaperAccrualUsd(
    position,
    view,
    config,
    currentPrice,
    elapsedMs,
    adapter,
  );
  const currentValueUsd = resolvePaperMarkUsd(position, view, currentPrice, adapter);
  const updated: TPosition = {
    ...position,
    currentValueUsd,
    cumulativeFeesUsd: finiteNonNegative(position.cumulativeFeesUsd) + accrualUsd,
    lastAccruedAt: now,
  };
  const overheadUsd = adapter.entryOverheadUsd?.(updated) ?? 0;
  const marked = withPeakEquity(updated, overheadUsd);
  const exit = evaluateClmmPaperExit(
    marked,
    now,
    config,
    overheadUsd,
    adapter.timeboxDue?.(marked, now, config),
  );
  return exit === null ? { active: marked } : buildClosedOutcome(marked, exit, now);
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
      // The lane may publish a MEASURED stable APR sort key; the modeled
      // admission APR remains the fallback (and the floor is evaluated on it).
      const aRank = aView.rankAprPct ?? aView.feeAprPct ?? -1;
      const bRank = bView.rankAprPct ?? bView.feeAprPct ?? -1;
      return (
        bRank - aRank ||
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
    const updated = updateOpenPosition(position, observation, view, now, config, adapter);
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
function isLossClose(position: ClmmPaperPositionBase): boolean {
  // Fail closed: a stop-loss close or an unpriced/non-finite realized PnL is a
  // loss even if the stored number is missing or positive.
  if (position.closeReason === "stop-loss") return true;
  if (position.realizedPnlUsd === null) return true;
  if (!Number.isFinite(position.realizedPnlUsd)) return true;
  return position.realizedPnlUsd < 0;
}

interface LatestClosedPosition {
  readonly closedAt: number;
  readonly isLoss: boolean;
}

function isLossCooldownArmed(lossCooldownMs: number | undefined): lossCooldownMs is number {
  return lossCooldownMs !== undefined && Number.isFinite(lossCooldownMs) && lossCooldownMs > 0;
}

function recordLatestClosed(
  latestByPool: Map<string, LatestClosedPosition>,
  malformedLossPools: Set<string>,
  position: ClmmPaperPositionBase,
): void {
  if (position.closedAt === null) return;
  const loss = isLossClose(position);
  if (!Number.isFinite(position.closedAt)) {
    if (loss) malformedLossPools.add(position.poolAddress);
    return;
  }
  const existing = latestByPool.get(position.poolAddress);
  if (existing === undefined || position.closedAt > existing.closedAt) {
    latestByPool.set(position.poolAddress, { closedAt: position.closedAt, isLoss: loss });
    return;
  }
  if (position.closedAt === existing.closedAt && loss) {
    latestByPool.set(position.poolAddress, { closedAt: existing.closedAt, isLoss: true });
  }
}

function latestCloseBlocks(
  latest: LatestClosedPosition,
  now: number,
  lossCooldownMs: number,
): boolean {
  if (!latest.isLoss) return false;
  return !Number.isFinite(now) || now - latest.closedAt < lossCooldownMs;
}

/**
 * Pools whose most recent closed position is a loss still inside the
 * configured cooldown window. The latest close is the highest finite
 * `closedAt`; a timestamp tie is fail-closed (any loss at that instant blocks).
 * A malformed (non-finite) `closedAt` on a loss also blocks fail-closed.
 */
function lossCooldownBlockedPools<TPosition extends ClmmPaperPositionBase>(
  positions: ReadonlyArray<TPosition>,
  now: number,
  lossCooldownMs: number | undefined,
): ReadonlySet<string> {
  const blocked = new Set<string>();
  if (!isLossCooldownArmed(lossCooldownMs)) return blocked;
  const latestByPool = new Map<string, LatestClosedPosition>();
  const malformedLossPools = new Set<string>();
  for (const position of positions) {
    recordLatestClosed(latestByPool, malformedLossPools, position);
  }
  for (const [poolAddress, latest] of latestByPool) {
    if (latestCloseBlocks(latest, now, lossCooldownMs)) blocked.add(poolAddress);
  }
  for (const poolAddress of malformedLossPools) blocked.add(poolAddress);
  return blocked;
}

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
  const cooldownBlockedPools = lossCooldownBlockedPools(positions, now, config.lossCooldownMs);
  const excludedPools = new Set([
    ...capacity.openPools,
    ...book.closedPools,
    ...cooldownBlockedPools,
  ]);
  const admissionSkips: Array<{ readonly poolAddress: string; readonly reason: "loss-cooldown" }> =
    [];
  for (const observation of uniqueObservations) {
    const view = adapter.viewObservation(observation);
    if (!cooldownBlockedPools.has(view.poolAddress)) continue;
    if (capacity.openPools.has(view.poolAddress) || book.closedPools.has(view.poolAddress))
      continue;
    if (!adapter.isCandidate(observation, config)) continue;
    admissionSkips.push({ poolAddress: view.poolAddress, reason: "loss-cooldown" });
  }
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
    admissionSkips,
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
