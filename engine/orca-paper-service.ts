import { randomUUID } from "node:crypto";
import type { AppConfig } from "./config-service.js";
import type { OrcaPoolObservation } from "./orca-market-service.js";
import type { OrcaPaperPositionRecord } from "./types.js";
import {
  alignedTickRangeForPriceBand,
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
  computeClmmFeeShare as computeOrcaWhirlpoolFeeShare,
  computeClmmLpValueUsd as computeOrcaWhirlpoolLpValueUsd,
  computeClmmPaperFeeAccrual as computeOrcaPaperFeeAccrual,
  evaluateClmmPaperExit as evaluateOrcaPaperExit,
  summarizeClmmPaperBook as summarizeOrcaPaperBook,
} from "./venues/clmm-paper-kernel.js";

/**
 * Paper-only Orca Whirlpool lane over the shared CLMM paper kernel
 * (`engine/venues/clmm-paper-kernel.ts`). Venue-specific admission stays
 * here: Whirlpool safety flags, active liquidity, decimals, tick, and
 * spacing-aligned tick bounds for transparency. Pure simulation — no
 * wallet/tx/ledger side effects.
 */

export type OrcaPaperConfig = ClmmPaperConfig;
export type OrcaWhirlpoolLpValueParams = ClmmLpValueParams;
export type OrcaWhirlpoolFeeShareParams = ClmmFeeShareParams;
export type OrcaPaperFeeAccrualParams = ClmmPaperFeeAccrualParams;
export type OrcaPaperExitDecision = ClmmPaperExitDecision;
export type OrcaPaperClosedSummary = ClmmPaperClosedSummary;
export type OrcaPaperLaneChanges = ClmmPaperLaneChanges<OrcaPaperPositionRecord>;
export type OrcaPaperBookSummary = ClmmPaperBookSummary;

export interface EvaluateOrcaPaperLaneInput {
  readonly now: number;
  readonly config: OrcaPaperConfig;
  readonly positions: ReadonlyArray<OrcaPaperPositionRecord>;
  readonly observations: ReadonlyArray<OrcaPoolObservation>;
  /** Injectable id factory for deterministic tests. */
  readonly makePositionId?: (poolAddress: string) => string;
}

/** Map resolved AppConfig fields to the pure paper-lane configuration. */
export function orcaPaperConfigFrom(config: AppConfig, refreshIntervalMs: number): OrcaPaperConfig {
  return resolveClmmPaperConfig({
    portfolioUsd: config.orcaPaperPortfolioUsd,
    entrySizeUsd: config.orcaPaperEntrySizeUsd,
    maxOpenPositions: config.orcaPaperMaxOpenPositions,
    refreshIntervalMs,
    minTvlUsd: config.orcaPaperMinTvlUsd,
    minFeeAprPct: config.orcaPaperMinFeeAprPct,
    minPoolAgeHours: config.orcaPaperMinPoolAgeHours,
    rangeHalfWidthPct: config.orcaPaperRangeHalfWidthPct,
    takeProfitPct: config.orcaPaperTakeProfitPct,
    stopLossPct: config.orcaPaperStopLossPct,
    maxHoldHours: config.orcaPaperMaxHoldHours,
  });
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

function orcaObservationView(observation: OrcaPoolObservation): ClmmPaperObservationView {
  return normalizeClmmPaperObservation({
    poolAddress: observation.poolAddress,
    priceNative: observation.priceNative,
    tvlUsd: observation.tvlUsd,
    fees24hUsd: observation.fees24hUsd,
    volume24hUsd: observation.volume24hUsd,
    feeAprPct: observation.feeAprPct,
    poolAgeHours: observation.poolAgeHours,
    quotePriceUsd: observation.tokenYPriceUsd,
  });
}

export function isOrcaPaperCandidate(
  observation: OrcaPoolObservation,
  config: Pick<OrcaPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
): boolean {
  return (
    hasValidWhirlpoolAdmission(observation) &&
    meetsClmmPaperMarketFloors(orcaObservationView(observation), config)
  );
}

function buildOrcaPaperPosition(
  observation: OrcaPoolObservation,
  view: ClmmPaperObservationView,
  config: OrcaPaperConfig,
  now: number,
  makePositionId: (poolAddress: string) => string,
): OrcaPaperPositionRecord | null {
  const price = view.priceNative;
  if (!finitePositive(price) || !finitePositive(config.entrySizeUsd)) return null;
  const band = priceBandAround(price, config.rangeHalfWidthPct);
  if (band === null) return null;
  const { lowerPrice, upperPrice } = band;
  // Record spacing-aligned tick bounds for transparency (the simulation
  // marks off the price band; tick alignment never fabricates a position
  // the price band did not define).
  const alignedTicks = alignedTickRangeForPriceBand({
    lowerPrice,
    upperPrice,
    tickSpacing: observation.tickSpacing,
    decimalsX: observation.tokenX.decimals,
    decimalsY: observation.tokenY.decimals,
  });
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
    entryQuotePriceUsd: view.quotePriceUsd,
    entryTick: observation.currentTick,
    lowerTick: alignedTicks?.lowerTick ?? null,
    upperTick: alignedTicks?.upperTick ?? null,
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

const ORCA_PAPER_LANE_ADAPTER: ClmmPaperLaneAdapter<OrcaPoolObservation, OrcaPaperPositionRecord> =
  {
    viewObservation: orcaObservationView,
    isCandidate: isOrcaPaperCandidate,
    buildPosition: buildOrcaPaperPosition,
  };

function defaultPositionId(poolAddress: string): string {
  return `orca-paper-${poolAddress}-${randomUUID()}`;
}

/**
 * Advance the paper-only Orca book by one refresh: mark/accrue/exits for
 * open positions, then open qualified candidates while slots and virtual
 * cash remain. Pure: returns rows to persist; the caller owns DB writes and
 * logging.
 */
export function evaluateOrcaPaperLane(input: EvaluateOrcaPaperLaneInput): OrcaPaperLaneChanges {
  return evaluateClmmPaperLane({
    now: input.now,
    config: input.config,
    positions: input.positions,
    observations: input.observations,
    makePositionId: input.makePositionId ?? defaultPositionId,
    adapter: ORCA_PAPER_LANE_ADAPTER,
  });
}
