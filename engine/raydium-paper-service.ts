import { randomUUID } from "node:crypto";
import type { AppConfig } from "./config-service.js";
import {
  FEE_CAPTURE_REFERENCE_SPAN_PCT,
  PAPER_ACCRUAL_MAX_CONCENTRATION,
  paperCloseCostsUsd,
} from "./fee-capture.js";
import { computeRealizedPnlUsd } from "./pnl.js";
import type { RaydiumPoolObservation } from "./raydium-market-service.js";
import type { RaydiumPaperPositionRecord } from "./types.js";

/**
 * Paper-only Raydium CLMM lane.
 *
 * This module is PURE simulation math + deterministic book transitions. It
 * never touches a wallet, signs a transaction, or writes to the Meteora
 * position/paper-cash ledgers. The engine persists its rows in the isolated
 * `raydium_paper_positions` table (schema v43) only when
 * `RAYDIUM_PAPER_ENABLED=true` AND `PAPER_TRADING=true`.
 *
 * Model assumptions (prototype, documented in docs/raydium-paper-lane.md):
 * - Price range is a percentage band around the observed native price; no
 *   on-chain tick/NFT state is read or written. Tick spacing is only an
 *   admission prerequisite for CLMM pools.
 * - Mark value uses the constant-liquidity concentrated-LP value formula
 *   normalized so value at entry equals the deposited USD (IL + price exposure
 *   modeled; fees are accounted separately).
 * - Fee accrual uses the Raydium API's trailing-24h fees × a bounded estimated
 *   share (size/TVL × concentration, capped at 5× and 100%) while the current
 *   price is inside the range, with the same 2× refresh-interval elapsed cap
 *   pattern as Meteora paper accrual. It is a conservative estimate, not
 *   on-chain liquidity-share measurement.
 * - Exit checks use paper equity = current value + accrued fees: stop-loss,
 *   take-profit, timebox (in that precedence). Realized PnL subtracts
 *   `paperCloseCostsUsd` (round-trip swaps, harvest, conversion, tx costs).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const CLOSE_COST_MODEL = {
  swapCostPct: 0.005,
  harvestCostUsd: 0.01,
  conversionCostPct: 0.05,
  txCostUsd: 0.001,
} as const;

export interface RaydiumPaperConfig {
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

export interface RaydiumClmmLpValueParams {
  readonly depositedUsd: number;
  readonly entryPrice: number;
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly currentPrice: number;
  /**
   * Quote-token (tokenB) USD price at entry/now. When both are finite positive,
   * the native-price mark is scaled by current/entry so quote-token USD moves
   * are reflected; when either is missing/invalid the scale is 1 (the native
   * mark stands, never a fabricated quote move). Legacy rows without a stored
   * entry quote price use the same ratio-1 fallback.
   */
  readonly entryQuotePriceUsd?: number | null | undefined;
  readonly currentQuotePriceUsd?: number | null | undefined;
}

export interface RaydiumClmmFeeShareParams {
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  readonly entryPrice: number;
  readonly lowerPrice: number;
  readonly upperPrice: number;
}

export interface RaydiumPaperFeeAccrualParams extends RaydiumClmmFeeShareParams {
  readonly fees24hUsd: number;
  readonly currentPrice: number;
  readonly elapsedMs: number;
  readonly refreshIntervalMs: number;
}

export interface RaydiumPaperExitDecision {
  readonly reason: "stop-loss" | "take-profit" | "timebox";
  readonly realizedPnlUsd: number;
  readonly closeCostsUsd: number;
}

export interface EvaluateRaydiumPaperLaneInput {
  readonly now: number;
  readonly config: RaydiumPaperConfig;
  readonly positions: ReadonlyArray<RaydiumPaperPositionRecord>;
  readonly observations: ReadonlyArray<RaydiumPoolObservation>;
  /** Injectable id factory for deterministic tests. */
  readonly makePositionId?: (poolAddress: string) => string;
}

export interface RaydiumPaperClosedSummary {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly reason: string;
  readonly realizedPnlUsd: number;
  readonly closeCostsUsd: number;
}

export interface RaydiumPaperLaneChanges {
  readonly activeUpdates: ReadonlyArray<RaydiumPaperPositionRecord>;
  readonly closedPositions: ReadonlyArray<RaydiumPaperPositionRecord>;
  readonly openedPositions: ReadonlyArray<RaydiumPaperPositionRecord>;
  readonly closed: ReadonlyArray<RaydiumPaperClosedSummary>;
}

export interface RaydiumPaperBookSummary {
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
export function raydiumPaperConfigFrom(
  config: AppConfig,
  refreshIntervalMs: number,
): RaydiumPaperConfig {
  return {
    portfolioUsd: numberOrDefault(config.raydiumPaperPortfolioUsd, 1000),
    entrySizeUsd: numberOrDefault(config.raydiumPaperEntrySizeUsd, 100),
    maxOpenPositions: numberOrDefault(config.raydiumPaperMaxOpenPositions, 3),
    refreshIntervalMs,
    minTvlUsd: numberOrDefault(config.raydiumPaperMinTvlUsd, 20_000),
    minFeeAprPct: numberOrDefault(config.raydiumPaperMinFeeAprPct, 50),
    minPoolAgeHours: numberOrDefault(config.raydiumPaperMinPoolAgeHours, 24),
    rangeHalfWidthPct: numberOrDefault(config.raydiumPaperRangeHalfWidthPct, 0.15),
    takeProfitPct: numberOrDefault(config.raydiumPaperTakeProfitPct, 0.1),
    stopLossPct: numberOrDefault(config.raydiumPaperStopLossPct, 0.15),
    maxHoldMs: numberOrDefault(config.raydiumPaperMaxHoldHours, 12) * 3_600_000,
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

/**
 * Simulated concentrated-LP USD mark, normalized so the entry price values the
 * position at exactly `depositedUsd`. Invalid inputs fall back to the cost
 * basis (never NaN/negative).
 */
function hasValidLpValueInputs(params: RaydiumClmmLpValueParams): boolean {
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

export function computeRaydiumClmmLpValueUsd(params: RaydiumClmmLpValueParams): number {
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
export function computeRaydiumClmmFeeShare(params: RaydiumClmmFeeShareParams): number {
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

/**
 * One refresh interval of paper fee accrual while price is inside the range.
 * Elapsed time is capped at 2× the refresh interval (same anti-lump guard as
 * Meteora paper accrual). Out-of-range, missing fee/TVL, or invalid elapsed
 * windows accrue 0 — never fabricate.
 */
function hasInRangeAccrualPrice(params: RaydiumPaperFeeAccrualParams): boolean {
  return (
    finitePositive(params.currentPrice) &&
    params.currentPrice >= params.lowerPrice &&
    params.currentPrice <= params.upperPrice
  );
}

function hasValidAccrualWindow(params: RaydiumPaperFeeAccrualParams): boolean {
  return (
    Number.isFinite(params.elapsedMs) &&
    Number.isFinite(params.refreshIntervalMs) &&
    params.elapsedMs > 0 &&
    params.refreshIntervalMs > 0
  );
}

export function computeRaydiumPaperFeeAccrual(params: RaydiumPaperFeeAccrualParams): number {
  if (
    !finitePositive(params.fees24hUsd) ||
    !finitePositive(params.poolTvlUsd) ||
    !hasInRangeAccrualPrice(params) ||
    !hasValidAccrualWindow(params)
  ) {
    return 0;
  }
  const windowMs = Math.min(params.elapsedMs, 2 * params.refreshIntervalMs);
  const share = computeRaydiumClmmFeeShare(params);
  if (!(share > 0)) return 0;
  const accrual = params.fees24hUsd * share * (windowMs / DAY_MS);
  return Number.isFinite(accrual) && accrual > 0 ? accrual : 0;
}

function hasValidClmmAdmission(observation: RaydiumPoolObservation): boolean {
  return (
    observation.venue === "raydium-clmm" &&
    finitePositive(observation.priceNative) &&
    finitePositive(observation.tickSpacing) &&
    finitePositive(observation.feeRate)
  );
}

function meetsPaperMarketFloors(
  observation: RaydiumPoolObservation,
  config: Pick<RaydiumPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
): boolean {
  return (
    observation.tvlUsd >= config.minTvlUsd &&
    observation.volume24hUsd > 0 &&
    observation.feeAprPct !== null &&
    observation.feeAprPct >= config.minFeeAprPct &&
    observation.poolAgeHours !== null &&
    observation.poolAgeHours >= config.minPoolAgeHours
  );
}

export function isRaydiumPaperCandidate(
  observation: RaydiumPoolObservation,
  config: Pick<RaydiumPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
): boolean {
  return hasValidClmmAdmission(observation) && meetsPaperMarketFloors(observation, config);
}

/**
 * Paper exit decision for an existing open position using its already-updated
 * mark/fees. Precedence: stop-loss → take-profit → timebox. Realized PnL
 * subtracts the modeled paper close costs.
 */
export function evaluateRaydiumPaperExit(
  position: RaydiumPaperPositionRecord,
  now: number,
  config: Pick<RaydiumPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs">,
): RaydiumPaperExitDecision | null {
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
  const reason: RaydiumPaperExitDecision["reason"] | null =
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
  readonly active?: RaydiumPaperPositionRecord;
  readonly closed?: RaydiumPaperPositionRecord;
  readonly closedSummary?: RaydiumPaperClosedSummary;
}

function buildClosedOutcome(
  position: RaydiumPaperPositionRecord,
  exit: RaydiumPaperExitDecision,
  now: number,
): UpdatedOpenPosition {
  const closed: RaydiumPaperPositionRecord = {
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
  position: RaydiumPaperPositionRecord,
  now: number,
  config: RaydiumPaperConfig,
): UpdatedOpenPosition | null {
  const exit = evaluateRaydiumPaperExit(position, now, config);
  return exit === null ? null : buildClosedOutcome(position, exit, now);
}

function updateOpenPosition(
  position: RaydiumPaperPositionRecord,
  observation: RaydiumPoolObservation | undefined,
  now: number,
  config: RaydiumPaperConfig,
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
  const accrualUsd = computeRaydiumPaperFeeAccrual({
    fees24hUsd: observation.fees24hUsd,
    poolTvlUsd: observation.tvlUsd,
    positionSizeUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    elapsedMs,
    refreshIntervalMs: config.refreshIntervalMs,
  });
  const currentValueUsd = computeRaydiumClmmLpValueUsd({
    depositedUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    entryQuotePriceUsd: position.entryQuotePriceUsd,
    currentQuotePriceUsd: observation.tokenBPriceUsd,
  });
  const updated: RaydiumPaperPositionRecord = {
    ...position,
    currentValueUsd,
    cumulativeFeesUsd: finiteNonNegative(position.cumulativeFeesUsd) + accrualUsd,
    lastAccruedAt: now,
  };
  const exit = evaluateRaydiumPaperExit(updated, now, config);
  return exit === null ? { active: updated } : buildClosedOutcome(updated, exit, now);
}

function remainingOpenPositions(
  positions: ReadonlyArray<RaydiumPaperPositionRecord>,
  closedIds: ReadonlySet<string>,
): ReadonlyArray<RaydiumPaperPositionRecord> {
  return positions.filter(
    (position) => position.closedAt === null && !closedIds.has(position.positionId),
  );
}

function rankCandidates(
  observations: ReadonlyArray<RaydiumPoolObservation>,
  excludedPools: ReadonlySet<string>,
  config: RaydiumPaperConfig,
): ReadonlyArray<RaydiumPoolObservation> {
  return observations
    .filter(
      (observation) =>
        !excludedPools.has(observation.poolAddress) && isRaydiumPaperCandidate(observation, config),
    )
    .slice()
    .sort(
      (a, b) =>
        (b.feeAprPct ?? 0) - (a.feeAprPct ?? 0) ||
        b.tvlUsd - a.tvlUsd ||
        a.poolAddress.localeCompare(b.poolAddress),
    );
}

function buildPaperPosition(
  observation: RaydiumPoolObservation,
  config: RaydiumPaperConfig,
  now: number,
  makePositionId: (poolAddress: string) => string,
): RaydiumPaperPositionRecord | null {
  const price = observation.priceNative;
  if (!finitePositive(price) || !finitePositive(config.entrySizeUsd)) return null;
  if (!finitePositive(config.rangeHalfWidthPct) || config.rangeHalfWidthPct >= 1) return null;
  const lowerPrice = price * (1 - config.rangeHalfWidthPct);
  const upperPrice = price * (1 + config.rangeHalfWidthPct);
  if (!(lowerPrice > 0) || !(upperPrice > lowerPrice) || !Number.isFinite(upperPrice)) return null;
  return {
    positionId: makePositionId(observation.poolAddress),
    poolAddress: observation.poolAddress,
    venue: observation.venue,
    pairName: observation.pairName,
    tokenAMint: observation.tokenA.mint,
    tokenASymbol: observation.tokenA.symbol,
    tokenADecimals: observation.tokenA.decimals,
    tokenBMint: observation.tokenB.mint,
    tokenBSymbol: observation.tokenB.symbol,
    tokenBDecimals: observation.tokenB.decimals,
    entryPriceNative: price,
    entryQuotePriceUsd: finitePositive(observation.tokenBPriceUsd)
      ? observation.tokenBPriceUsd
      : null,
    lowerPrice,
    upperPrice,
    depositedUsd: config.entrySizeUsd,
    currentValueUsd: config.entrySizeUsd,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: observation.feeAprPct,
    entryTvlUsd: observation.tvlUsd,
    entryFeeRate: observation.feeRate,
    entryPoolAgeHours: observation.poolAgeHours,
    openedAt: now,
    lastAccruedAt: now,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
  };
}

function sumClosedRealized(positions: ReadonlyArray<RaydiumPaperPositionRecord>): number {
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
  readonly activeUpdates: ReadonlyArray<RaydiumPaperPositionRecord>;
  readonly closedPositions: ReadonlyArray<RaydiumPaperPositionRecord>;
  readonly closed: ReadonlyArray<RaydiumPaperClosedSummary>;
  readonly closedIds: ReadonlySet<string>;
  readonly closedPools: ReadonlySet<string>;
}

function advanceOpenPositionBook(
  positions: ReadonlyArray<RaydiumPaperPositionRecord>,
  observationByPool: ReadonlyMap<string, RaydiumPoolObservation>,
  now: number,
  config: RaydiumPaperConfig,
): AdvancedPaperBook {
  const activeUpdates: RaydiumPaperPositionRecord[] = [];
  const closedPositions: RaydiumPaperPositionRecord[] = [];
  const closed: RaydiumPaperClosedSummary[] = [];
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
  positions: ReadonlyArray<RaydiumPaperPositionRecord>,
  book: AdvancedPaperBook,
  config: RaydiumPaperConfig,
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
  const portfolioUsd = Math.max(0, finiteSigned(config.portfolioUsd));
  const entrySizeUsd = finitePositive(config.entrySizeUsd) ? config.entrySizeUsd : 0;
  const maxOpenPositions = Number.isFinite(config.maxOpenPositions)
    ? Math.max(0, Math.trunc(config.maxOpenPositions))
    : 0;
  return {
    availableCashUsd: entrySizeUsd > 0 ? Math.max(0, portfolioUsd + realizedUsd - investedUsd) : 0,
    slots: entrySizeUsd > 0 ? Math.max(0, maxOpenPositions - remainingOpen.length) : 0,
    openPools,
  };
}

function openPaperCandidates(
  observations: ReadonlyArray<RaydiumPoolObservation>,
  excludedPools: ReadonlySet<string>,
  config: RaydiumPaperConfig,
  now: number,
  capacity: PaperEntryCapacity,
  makePositionId: (poolAddress: string) => string,
): ReadonlyArray<RaydiumPaperPositionRecord> {
  const opened: RaydiumPaperPositionRecord[] = [];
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
 * Advance the paper-only Raydium book by one refresh: mark/accrue/exits for
 * open positions, then open qualified candidates while slots and virtual cash
 * remain. Pure: returns rows to persist; the caller owns DB writes and logging.
 */
export function evaluateRaydiumPaperLane(
  input: EvaluateRaydiumPaperLaneInput,
): RaydiumPaperLaneChanges {
  const { now, config, positions, observations } = input;
  const observationByPool = new Map<string, RaydiumPoolObservation>(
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
  return `raydium-paper-${poolAddress}-${randomUUID()}`;
}

export function summarizeRaydiumPaperBook(
  positions: ReadonlyArray<RaydiumPaperPositionRecord>,
): RaydiumPaperBookSummary {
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
