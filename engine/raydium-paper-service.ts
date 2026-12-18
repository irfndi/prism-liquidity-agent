import { randomUUID } from "node:crypto";
import type { AppConfig } from "./config-service.js";
import type { RaydiumPoolObservation } from "./raydium-market-service.js";
import type { RaydiumPaperPositionRecord } from "./types.js";
import {
  evaluateClmmPaperLane,
  finitePositive,
  meetsClmmPaperMarketFloors,
  normalizeClmmPaperObservation,
  priceBandAround,
  resolveClmmPaperConfig,
  type ClmmFeeShareParams,
  type ClmmLpValueParams,
  type ClmmPaperBookSummary,
  type ClmmPaperClosedSummary,
  type ClmmPaperConfig,
  type ClmmPaperExitDecision,
  type ClmmPaperFeeAccrualParams,
  type ClmmPaperLaneAdapter,
  type ClmmPaperLaneChanges,
  type ClmmPaperObservationView,
} from "./venues/clmm-paper-kernel.js";

export {
  computeClmmFeeShare as computeRaydiumClmmFeeShare,
  computeClmmLpValueUsd as computeRaydiumClmmLpValueUsd,
  computeClmmPaperFeeAccrual as computeRaydiumPaperFeeAccrual,
  evaluateClmmPaperExit as evaluateRaydiumPaperExit,
  summarizeClmmPaperBook as summarizeRaydiumPaperBook,
} from "./venues/clmm-paper-kernel.js";

/**
 * Paper-only Raydium CLMM lane over the shared CLMM paper kernel
 * (`engine/venues/clmm-paper-kernel.ts`): venue-specific observation shaping,
 * admission guards (venue/tick spacing/fee rate) and persisted row mapping
 * only. Pure simulation — no wallet/tx/ledger side effects.
 */

export type RaydiumPaperConfig = ClmmPaperConfig;
export type RaydiumClmmLpValueParams = ClmmLpValueParams;
export type RaydiumClmmFeeShareParams = ClmmFeeShareParams;
export type RaydiumPaperFeeAccrualParams = ClmmPaperFeeAccrualParams;
export type RaydiumPaperExitDecision = ClmmPaperExitDecision;
export type RaydiumPaperClosedSummary = ClmmPaperClosedSummary;
export type RaydiumPaperLaneChanges = ClmmPaperLaneChanges<RaydiumPaperPositionRecord>;
export type RaydiumPaperBookSummary = ClmmPaperBookSummary;

export interface EvaluateRaydiumPaperLaneInput {
  readonly now: number;
  readonly config: RaydiumPaperConfig;
  readonly positions: ReadonlyArray<RaydiumPaperPositionRecord>;
  readonly observations: ReadonlyArray<RaydiumPoolObservation>;
  /** Injectable id factory for deterministic tests. */
  readonly makePositionId?: (poolAddress: string) => string;
}

/** Map resolved AppConfig fields to the pure paper-lane configuration. */
export function raydiumPaperConfigFrom(
  config: AppConfig,
  refreshIntervalMs: number,
): RaydiumPaperConfig {
  return resolveClmmPaperConfig({
    portfolioUsd: config.raydiumPaperPortfolioUsd,
    entrySizeUsd: config.raydiumPaperEntrySizeUsd,
    maxOpenPositions: config.raydiumPaperMaxOpenPositions,
    refreshIntervalMs,
    minTvlUsd: config.raydiumPaperMinTvlUsd,
    minFeeAprPct: config.raydiumPaperMinFeeAprPct,
    minPoolAgeHours: config.raydiumPaperMinPoolAgeHours,
    rangeHalfWidthPct: config.raydiumPaperRangeHalfWidthPct,
    takeProfitPct: config.raydiumPaperTakeProfitPct,
    stopLossPct: config.raydiumPaperStopLossPct,
    maxHoldHours: config.raydiumPaperMaxHoldHours,
  });
}

function raydiumObservationView(observation: RaydiumPoolObservation): ClmmPaperObservationView {
  return normalizeClmmPaperObservation({
    poolAddress: observation.poolAddress,
    priceNative: observation.priceNative,
    tvlUsd: observation.tvlUsd,
    fees24hUsd: observation.fees24hUsd,
    volume24hUsd: observation.volume24hUsd,
    feeAprPct: observation.feeAprPct,
    poolAgeHours: observation.poolAgeHours,
    quotePriceUsd: observation.tokenBPriceUsd,
  });
}

export function isRaydiumPaperCandidate(
  observation: RaydiumPoolObservation,
  config: Pick<RaydiumPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
): boolean {
  const admissionOk =
    observation.venue === "raydium-clmm" &&
    finitePositive(observation.priceNative) &&
    finitePositive(observation.tickSpacing) &&
    finitePositive(observation.feeRate);
  return admissionOk && meetsClmmPaperMarketFloors(raydiumObservationView(observation), config);
}

function buildRaydiumPaperPosition(
  observation: RaydiumPoolObservation,
  view: ClmmPaperObservationView,
  config: RaydiumPaperConfig,
  now: number,
  makePositionId: (poolAddress: string) => string,
): RaydiumPaperPositionRecord | null {
  const price = view.priceNative;
  if (!finitePositive(price) || !finitePositive(config.entrySizeUsd)) return null;
  const band = priceBandAround(price, config.rangeHalfWidthPct);
  if (band === null) return null;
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
    entryQuotePriceUsd: view.quotePriceUsd,
    lowerPrice: band.lowerPrice,
    upperPrice: band.upperPrice,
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

const RAYDIUM_PAPER_LANE_ADAPTER: ClmmPaperLaneAdapter<
  RaydiumPoolObservation,
  RaydiumPaperPositionRecord
> = {
  viewObservation: raydiumObservationView,
  isCandidate: isRaydiumPaperCandidate,
  buildPosition: buildRaydiumPaperPosition,
};

function defaultPositionId(poolAddress: string): string {
  return `raydium-paper-${poolAddress}-${randomUUID()}`;
}

/**
 * Advance the paper-only Raydium book by one refresh: mark/accrue/exits for
 * open positions, then open qualified candidates while slots and virtual cash
 * remain. Pure: returns rows to persist; the caller owns DB writes and logging.
 */
export function evaluateRaydiumPaperLane(
  input: EvaluateRaydiumPaperLaneInput,
): RaydiumPaperLaneChanges {
  return evaluateClmmPaperLane({
    now: input.now,
    config: input.config,
    positions: input.positions,
    observations: input.observations,
    makePositionId: input.makePositionId ?? defaultPositionId,
    adapter: RAYDIUM_PAPER_LANE_ADAPTER,
  });
}
