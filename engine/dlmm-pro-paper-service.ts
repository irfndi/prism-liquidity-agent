import { randomUUID } from "node:crypto";
import type { AppConfig } from "./config-service.js";
import type { DlmmProPoolObservation } from "./dlmm-pro-market-service.js";
import type { DlmmProPaperPositionRecord } from "./types.js";
import { expectedAverageFeePctFromNow, feePctAtTime } from "./venues/dlmm-pro-readonly.js";
import {
  alignedTickRangeForPriceBand,
  evaluateClmmPaperLane,
  finitePositive,
  meetsClmmPaperMarketFloors,
  normalizeClmmPaperObservation,
  priceBandAround,
  resolveClmmPaperConfig,
  summarizeClmmPaperBook,
  type ClmmPaperBookSummary,
  type ClmmPaperConfig,
  type ClmmPaperLaneAdapter,
  type ClmmPaperLaneChanges,
  type ClmmPaperObservationView,
} from "./venues/clmm-paper-kernel.js";
import { feeAprPctFrom24h } from "./venues/readonly-http.js";

/**
 * Paper-only Meteora DLMM Pro lane over the shared CLMM paper kernel
 * (`engine/venues/clmm-paper-kernel.ts`). Venue-specific admission stays here:
 *
 * - Fail-closed access gate: `poolEnterEligibility.eligible === true` plus an
 *   explicitly active pool, a known activation timestamp at or before now, a
 *   known-clear breaker, and clear action-disabled state (unknown or disabled
 *   blocks ENTER). The live API exposes `pool_config.is_activated` and
 *   per-action switches instead of an activation timestamp or breaker field,
 *   and a blacklisted pool is never enter-eligible. This mirrors the Lean
 *   `dlmm_pro_access_open` kernel exactly: `breakerTripped === null` and
 *   `activationTimeMs === null` reject.
 * - Scheduled-fee admission: the fee APR floor is evaluated on the
 *   time-weighted `expectedAverageFeePct` over the configured hold horizon
 *   (fee% × measured 24h volume / TVL), NEVER on a transient cliff-fee print.
 * - Fees accrue from that same scheduled average fee × real volume, so a
 *   decaying pool's paper income follows its schedule instead of a spike.
 *
 * Pure simulation — no wallet/tx/ledger side effects; rows persist only to
 * the isolated `dlmm_pro_paper_positions` table via `DbService`.
 */

export type DlmmProPaperConfig = ClmmPaperConfig & {
  /** Hold horizon over which the scheduled fee average is evaluated (ms). */
  readonly holdHorizonMs: number;
};

export type DlmmProPaperLaneChanges = ClmmPaperLaneChanges<DlmmProPaperPositionRecord>;
export type DlmmProPaperBookSummary = ClmmPaperBookSummary;

export interface EvaluateDlmmProPaperLaneInput {
  readonly now: number;
  readonly config: DlmmProPaperConfig;
  readonly positions: ReadonlyArray<DlmmProPaperPositionRecord>;
  readonly observations: ReadonlyArray<DlmmProPoolObservation>;
  /** Injectable id factory for deterministic tests. */
  readonly makePositionId?: (poolAddress: string) => string;
}

/** Map resolved AppConfig fields to the pure paper-lane configuration. */
export function dlmmProPaperConfigFrom(
  config: AppConfig,
  refreshIntervalMs: number,
): DlmmProPaperConfig {
  const resolved = resolveClmmPaperConfig({
    portfolioUsd: config.dlmmProPaperPortfolioUsd,
    entrySizeUsd: config.dlmmProPaperEntrySizeUsd,
    maxOpenPositions: config.dlmmProPaperMaxOpenPositions,
    refreshIntervalMs,
    minTvlUsd: config.dlmmProPaperMinTvlUsd,
    minFeeAprPct: config.dlmmProPaperMinFeeAprPct,
    minPoolAgeHours: config.dlmmProPaperMinPoolAgeHours,
    rangeHalfWidthPct: config.dlmmProPaperRangeHalfWidthPct,
    takeProfitPct: config.dlmmProPaperTakeProfitPct,
    stopLossPct: config.dlmmProPaperStopLossPct,
    maxHoldHours: config.dlmmProPaperMaxHoldHours,
  });
  const holdHorizonHours = config.dlmmProPaperHoldHorizonHours ?? 12;
  return { ...resolved, holdHorizonMs: holdHorizonHours * 3_600_000 };
}

interface ScheduledFeeMetrics {
  readonly expectedAverageFeePct: number | null;
  readonly expectedFees24hUsd: number | null;
  readonly expectedFeeAprPct: number | null;
}

function scheduledFeeMetrics(
  observation: DlmmProPoolObservation,
  holdHorizonMs: number,
  nowMs: number,
): ScheduledFeeMetrics {
  if (observation.feeSchedule === null) {
    return { expectedAverageFeePct: null, expectedFees24hUsd: null, expectedFeeAprPct: null };
  }
  const expectedAverageFeePct = expectedAverageFeePctFromNow(
    observation.feeSchedule,
    observation.activationTimeMs,
    nowMs,
    holdHorizonMs,
  );
  if (expectedAverageFeePct === null) {
    return { expectedAverageFeePct: null, expectedFees24hUsd: null, expectedFeeAprPct: null };
  }
  const rawFees =
    observation.volume24hUsd === null
      ? null
      : (expectedAverageFeePct / 100) * observation.volume24hUsd;
  const expectedFees24hUsd =
    rawFees !== null && Number.isFinite(rawFees) && rawFees >= 0 ? rawFees : null;
  return {
    expectedAverageFeePct,
    expectedFees24hUsd,
    expectedFeeAprPct: feeAprPctFrom24h(expectedFees24hUsd, observation.tvlUsd),
  };
}

function dlmmProObservationView(
  observation: DlmmProPoolObservation,
  holdHorizonMs: number,
  nowMs: number,
): ClmmPaperObservationView {
  const metrics = scheduledFeeMetrics(observation, holdHorizonMs, nowMs);
  return normalizeClmmPaperObservation({
    poolAddress: observation.poolAddress,
    priceNative: observation.priceNative,
    tvlUsd: observation.tvlUsd,
    fees24hUsd: metrics.expectedFees24hUsd,
    volume24hUsd: observation.volume24hUsd,
    feeAprPct: metrics.expectedFeeAprPct,
    poolAgeHours: observation.poolAgeHours,
    quotePriceUsd: observation.tokenYPriceUsd,
  });
}

function hasBasicPoolFields(observation: DlmmProPoolObservation): boolean {
  return (
    observation.venue === "meteora-dlmm-pro" &&
    finitePositive(observation.priceNative) &&
    finitePositive(observation.tickSpacing) &&
    observation.currentTick !== null &&
    Number.isSafeInteger(observation.currentTick) &&
    observation.tokenX.decimals !== null &&
    observation.tokenY.decimals !== null &&
    observation.feeSchedule !== null
  );
}

function hasOpenAccessState(observation: DlmmProPoolObservation, nowMs: number): boolean {
  return (
    observation.isActive === true &&
    observation.poolEnterEligibility.eligible === true &&
    observation.activationTimeMs !== null &&
    nowMs >= observation.activationTimeMs &&
    observation.circuitBreakerTripped === false &&
    observation.actionsDisabled === false
  );
}

function hasValidDlmmProAdmission(observation: DlmmProPoolObservation, nowMs: number): boolean {
  return hasBasicPoolFields(observation) && hasOpenAccessState(observation, nowMs);
}

function isDlmmProPaperCandidate(
  observation: DlmmProPoolObservation,
  config: DlmmProPaperConfig,
  nowMs: number,
): boolean {
  if (!hasValidDlmmProAdmission(observation, nowMs)) return false;
  return meetsClmmPaperMarketFloors(
    dlmmProObservationView(observation, config.holdHorizonMs, nowMs),
    config,
  );
}

function alignedTicksForBand(
  observation: DlmmProPoolObservation,
  band: { readonly lowerPrice: number; readonly upperPrice: number },
): { readonly lowerTick: number; readonly upperTick: number } | null {
  return alignedTickRangeForPriceBand({
    lowerPrice: band.lowerPrice,
    upperPrice: band.upperPrice,
    tickSpacing: observation.tickSpacing,
    decimalsX: observation.tokenX.decimals,
    decimalsY: observation.tokenY.decimals,
  });
}

function entryFeeRatePpm(feePctNow: number | null): number | null {
  return feePctNow !== null && Number.isFinite(feePctNow) ? Math.round(feePctNow * 10_000) : null;
}

function buildDlmmProPaperPosition(
  observation: DlmmProPoolObservation,
  view: ClmmPaperObservationView,
  config: ClmmPaperConfig,
  holdHorizonMs: number,
  now: number,
  makePositionId: (poolAddress: string) => string,
): DlmmProPaperPositionRecord | null {
  const price = view.priceNative;
  if (!finitePositive(price) || !finitePositive(config.entrySizeUsd)) return null;
  const band = priceBandAround(price, config.rangeHalfWidthPct);
  if (band === null) return null;
  const { lowerPrice, upperPrice } = band;
  const alignedTicks = alignedTicksForBand(observation, band);
  const metrics = scheduledFeeMetrics(observation, holdHorizonMs, now);
  const feePctNow = feePctAtTime(observation.feeSchedule, observation.activationTimeMs, now);
  return {
    positionId: makePositionId(observation.poolAddress),
    poolAddress: observation.poolAddress,
    venue: "meteora-dlmm-pro",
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
    tickSpacing: finitePositive(observation.tickSpacing) ? observation.tickSpacing : null,
    lowerPrice,
    upperPrice,
    depositedUsd: config.entrySizeUsd,
    currentValueUsd: config.entrySizeUsd,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: metrics.expectedFeeAprPct,
    entryTvlUsd: observation.tvlUsd ?? 0,
    entryFeeRatePpm: entryFeeRatePpm(feePctNow),
    entryPoolAgeHours: observation.poolAgeHours,
    openedAt: now,
    lastAccruedAt: now,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
  };
}

function defaultPositionId(poolAddress: string): string {
  return `dlmm-pro-paper-${poolAddress}-${randomUUID()}`;
}

/**
 * Advance the paper-only DLMM Pro book by one refresh: mark/accrue/exits for
 * open positions, then open qualified candidates while slots and virtual
 * cash remain. Pure: returns rows to persist; the caller owns DB writes and
 * logging.
 */
export function evaluateDlmmProPaperLane(
  input: EvaluateDlmmProPaperLaneInput,
): DlmmProPaperLaneChanges {
  const config = input.config;
  const evaluationNow = input.now;
  const adapter: ClmmPaperLaneAdapter<DlmmProPoolObservation, DlmmProPaperPositionRecord> = {
    viewObservation: (observation) =>
      dlmmProObservationView(observation, config.holdHorizonMs, evaluationNow),
    isCandidate: (observation) => isDlmmProPaperCandidate(observation, config, evaluationNow),
    buildPosition: (observation, view, laneConfig, now, makePositionId) =>
      buildDlmmProPaperPosition(
        observation,
        view,
        laneConfig,
        config.holdHorizonMs,
        now,
        makePositionId,
      ),
  };
  return evaluateClmmPaperLane({
    now: input.now,
    config,
    positions: input.positions,
    observations: input.observations,
    makePositionId: input.makePositionId ?? defaultPositionId,
    adapter,
  });
}

export function summarizeDlmmProPaperBook(
  positions: ReadonlyArray<DlmmProPaperPositionRecord>,
): DlmmProPaperBookSummary {
  return summarizeClmmPaperBook(positions);
}
