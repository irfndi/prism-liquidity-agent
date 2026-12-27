import { randomUUID } from "node:crypto";
import type { AppConfig } from "./config-service.js";
import { SOL_MINT } from "./constants.js";
import { computeStableDailyFeesUsd } from "./dlmm-pro-capital-efficiency.js";
import type { DlmmProPoolObservation } from "./dlmm-pro-market-service.js";
import type { DlmmProPaperPositionRecord } from "./types.js";
import { expectedAverageFeePctFromNow, feePctAtTime } from "./venues/dlmm-pro-readonly.js";
import {
  alignedTickRangeForPriceBand,
  belowMarketQuoteRange,
  computeClmmLpValueUsd,
  computeClmmPaperFlatFeeAccrual,
  computeClmmSingleSidedYValueUsd,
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
 * - Token-safety parity with live: an explicitly blacklisted pool is refused,
 *   and a freeze-enabled leg whose provider record is not verified is refused
 *   (SOL and the configured stablecoin allowlist stay exempt). Unknown safety
 *   metadata fails open, exactly like the live screen.
 * - Scheduled-fee admission: the fee APR floor is evaluated on the
 *   time-weighted `expectedAverageFeePct` over the configured hold horizon
 *   (fee% × measured 24h volume / TVL), NEVER on a transient cliff-fee print,
 *   matching the live admission gate. Candidates are ORDERED by the measured
 *   stable windowed fee APR when the API publishes 1h/4h/12h/24h prints
 *   (mirroring the live `candidateOrder`), falling back to the scheduled APR.
 * - Geometry/accounting mirror live execution: a SOL-quoted pool (tokenY =
 *   SOL) opens the same below-market single-sided SOL bid the live cycle
 *   opens (out of range above at entry, $0 fees until price dips). Paper fees
 *   accrue at the honest flat `deposited / TVL` share (no concentration
 *   multiplier) from the conservative stable windowed daily fee when present,
 *   and the live `~0.005 SOL` entry overhead is debited from realized PnL.
 *
 * Pure simulation — no wallet/tx/ledger side effects; rows persist only to
 * the isolated `dlmm_pro_paper_positions` table via `DbService`.
 */

export type DlmmProPaperConfig = ClmmPaperConfig & {
  /** Hold horizon over which the scheduled fee average is evaluated (ms). */
  readonly holdHorizonMs: number;
  /**
   * Allowlisted stablecoin mints exempt from the freeze screen (same list the
   * live cycle passes). Optional so existing callers/tests keep compiling;
   * absent = only SOL is exempt.
   */
  readonly stablecoinMints?: ReadonlySet<string>;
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
  return {
    ...resolved,
    holdHorizonMs: holdHorizonHours * 3_600_000,
    stablecoinMints: config.stablecoinMints,
  };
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

/**
 * Conservative measured daily fee rate from the API's windowed prints
 * (`min(fees1h × 24, fees4h × 6, fees12h × 2, fees24h)`) — the shared live
 * helper, so paper ordering and accrual cannot drift from live. Null when no
 * window is usable; a 24h burst that already decayed is rejected by the
 * shorter windows.
 */
function stableWindowedDailyFeesUsd(observation: DlmmProPoolObservation): number | null {
  return computeStableDailyFeesUsd({
    fees1hUsd: observation.fees1hUsd ?? null,
    fees4hUsd: observation.fees4hUsd ?? null,
    fees12hUsd: observation.fees12hUsd ?? null,
    fees24hUsd: observation.fees24hUsd,
  });
}

function stableFeeAprPct(stableDailyFeesUsd: number | null, tvlUsd: number | null): number | null {
  if (stableDailyFeesUsd === null || !finitePositive(tvlUsd)) return null;
  const aprPct = (stableDailyFeesUsd / tvlUsd) * 365 * 100;
  return Number.isFinite(aprPct) && aprPct >= 0 ? aprPct : null;
}

function dlmmProObservationView(
  observation: DlmmProPoolObservation,
  holdHorizonMs: number,
  nowMs: number,
): ClmmPaperObservationView {
  const metrics = scheduledFeeMetrics(observation, holdHorizonMs, nowMs);
  const stableDailyFeesUsd = stableWindowedDailyFeesUsd(observation);
  const rankAprPct =
    stableFeeAprPct(stableDailyFeesUsd, observation.tvlUsd) ??
    metrics.expectedFeeAprPct ??
    undefined;
  return normalizeClmmPaperObservation({
    poolAddress: observation.poolAddress,
    priceNative: observation.priceNative,
    tvlUsd: observation.tvlUsd,
    // The scheduled expected fees stay the view's accrual base for legacy
    // two-sided rows; the honest measured base travels separately so only
    // live-mirror positions read it.
    fees24hUsd: metrics.expectedFees24hUsd,
    volume24hUsd: observation.volume24hUsd,
    feeAprPct: metrics.expectedFeeAprPct,
    poolAgeHours: observation.poolAgeHours,
    quotePriceUsd: observation.tokenYPriceUsd,
    stableDailyFeesUsd: stableDailyFeesUsd ?? undefined,
    rankAprPct,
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

/**
 * Token-safety screen mirroring the live cycle's `freezeRefusal`: an explicit
 * blacklist rejects, and a non-SOL / non-stablecoin leg with a live freeze
 * authority that the provider did not verify rejects. Unknown metadata fails
 * open (the live screen only rejects on explicit evidence).
 */
function safetyAllowsEntry(
  observation: DlmmProPoolObservation,
  config: DlmmProPaperConfig,
): boolean {
  const safety = observation.safety;
  if (safety === undefined) return true;
  if (safety.blacklisted === true) return false;
  const stablecoinMints = config.stablecoinMints;
  const legs: ReadonlyArray<{
    readonly mint: string;
    readonly freezeDisabled: boolean | null;
    readonly verified: boolean | null;
  }> = [
    {
      mint: observation.tokenX.mint,
      freezeDisabled: safety.freezeDisabledX,
      verified: safety.verifiedX,
    },
    {
      mint: observation.tokenY.mint,
      freezeDisabled: safety.freezeDisabledY,
      verified: safety.verifiedY,
    },
  ];
  for (const leg of legs) {
    if (leg.mint === SOL_MINT || stablecoinMints?.has(leg.mint) === true) continue;
    if (leg.freezeDisabled === false && leg.verified !== true) return false;
  }
  return true;
}

function isDlmmProPaperCandidate(
  observation: DlmmProPoolObservation,
  config: DlmmProPaperConfig,
  nowMs: number,
): boolean {
  if (!hasValidDlmmProAdmission(observation, nowMs)) return false;
  if (!safetyAllowsEntry(observation, config)) return false;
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

interface DlmmProPaperEntryGeometry {
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly lowerTick: number | null;
  readonly upperTick: number | null;
}

/**
 * The two-sided straddle live opens on non-SOL-quoted pools: a symmetric price
 * band around the active price, tick-aligned when the grid allows.
 */
function straddleEntryGeometry(
  observation: DlmmProPoolObservation,
  price: number,
  rangeHalfWidthPct: number,
): DlmmProPaperEntryGeometry | null {
  const band = priceBandAround(price, rangeHalfWidthPct);
  if (band === null) return null;
  const alignedTicks = alignedTicksForBand(observation, band);
  return {
    lowerPrice: band.lowerPrice,
    upperPrice: band.upperPrice,
    lowerTick: alignedTicks?.lowerTick ?? null,
    upperTick: alignedTicks?.upperTick ?? null,
  };
}

/**
 * The below-market single-sided SOL bid live opens on SOL-quoted pools:
 * strictly below the active tick, recording the exact live ticks and the
 * human prices they encode. Null when the grid/decimals make the live band
 * impossible (live refuses ENTER in the same cases).
 */
function liveMirrorEntryGeometry(
  observation: DlmmProPoolObservation,
  price: number,
  rangeHalfWidthPct: number,
): DlmmProPaperEntryGeometry | null {
  const currentTick = observation.currentTick;
  const tickSpacing = observation.tickSpacing;
  if (currentTick === null || !Number.isSafeInteger(currentTick)) return null;
  if (!finitePositive(tickSpacing)) return null;
  const range = belowMarketQuoteRange({
    priceNative: price,
    currentTick,
    tickSpacing,
    halfWidthPct: rangeHalfWidthPct,
    decimalsX: observation.tokenX.decimals,
    decimalsY: observation.tokenY.decimals,
  });
  if (range === null) return null;
  return {
    lowerPrice: range.lowerPrice,
    upperPrice: range.upperPrice,
    lowerTick: range.lowerTick,
    upperTick: range.upperTick,
  };
}

/**
 * A live-mirror position is a SOL-quoted band opened strictly BELOW the
 * recorded entry tick (`entryTick` is the active tick at ENTER). Legacy rows
 * (the earlier two-sided straddle at market) fail this predicate and keep the
 * shared mark, so existing books stay readable until reset.
 */
function isLiveMirrorSingleSidedY(position: DlmmProPaperPositionRecord): boolean {
  return (
    position.tokenYMint === SOL_MINT &&
    position.entryTick !== null &&
    position.lowerTick !== null &&
    position.upperTick !== null &&
    Number.isSafeInteger(position.entryTick) &&
    Number.isSafeInteger(position.lowerTick) &&
    Number.isSafeInteger(position.upperTick) &&
    position.lowerTick < position.upperTick &&
    position.upperTick < position.entryTick
  );
}

/** Measured entry overhead live pays on every funded DLMM Pro entry. */
const DLMM_PRO_PAPER_ENTRY_OVERHEAD_SOL = 0.005;
/** Finite fallback (~0.005 SOL at a typical SOL price) when SOL is unpriceable. */
const DLMM_PRO_PAPER_ENTRY_OVERHEAD_FALLBACK_USD = 0.3;

/**
 * Live entry overhead in USD. A SOL-quoted position stores the entry SOL
 * price on `entryQuotePriceUsd`; elsewhere the SOL price is unavailable to the
 * paper row, so the finite `$0.30` fallback applies (never a fabricated SOL
 * price).
 */
function dlmmProPaperEntryOverheadUsd(position: DlmmProPaperPositionRecord): number {
  const entrySolPriceUsd =
    position.tokenYMint === SOL_MINT && finitePositive(position.entryQuotePriceUsd)
      ? position.entryQuotePriceUsd
      : null;
  if (entrySolPriceUsd === null) return DLMM_PRO_PAPER_ENTRY_OVERHEAD_FALLBACK_USD;
  const overheadUsd = DLMM_PRO_PAPER_ENTRY_OVERHEAD_SOL * entrySolPriceUsd;
  return Number.isFinite(overheadUsd) && overheadUsd > 0
    ? overheadUsd
    : DLMM_PRO_PAPER_ENTRY_OVERHEAD_FALLBACK_USD;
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
  // SOL-quoted pools mirror live's single-sided below-market SOL bid; every
  // other pool keeps live's two-sided straddle at market.
  const geometry =
    observation.tokenY.mint === SOL_MINT
      ? liveMirrorEntryGeometry(observation, price, config.rangeHalfWidthPct)
      : straddleEntryGeometry(observation, price, config.rangeHalfWidthPct);
  if (geometry === null) return null;
  const { lowerPrice, upperPrice, lowerTick, upperTick } = geometry;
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
    lowerTick,
    upperTick,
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

/**
 * Lane mark: a live-mirror below-market quote-only bid is valued with the
 * exact single-sided-Y curve (100% SOL above the band, full X downside below
 * it); legacy two-sided rows keep the shared concentrated-LP mark.
 */
function dlmmProPaperMarkValueUsd(
  position: DlmmProPaperPositionRecord,
  view: ClmmPaperObservationView,
  currentPrice: number,
): number {
  if (isLiveMirrorSingleSidedY(position)) {
    return computeClmmSingleSidedYValueUsd({
      depositedUsd: position.depositedUsd,
      lowerPrice: position.lowerPrice,
      upperPrice: position.upperPrice,
      currentPrice,
      entryQuotePriceUsd: position.entryQuotePriceUsd,
      currentQuotePriceUsd: view.quotePriceUsd,
    });
  }
  return computeClmmLpValueUsd({
    depositedUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    entryQuotePriceUsd: position.entryQuotePriceUsd,
    currentQuotePriceUsd: view.quotePriceUsd,
  });
}

/**
 * Lane accrual: the honest flat TVL share (no concentration multiplier),
 * strictly in range. A live-mirror position books the measured stable windowed
 * daily fee when the API publishes windows; legacy rows keep the scheduled
 * expected base.
 */
function dlmmProPaperFeeAccrualUsd(
  position: DlmmProPaperPositionRecord,
  view: ClmmPaperObservationView,
  config: ClmmPaperConfig,
  currentPrice: number,
  elapsedMs: number,
): number {
  const feesDailyUsd = isLiveMirrorSingleSidedY(position)
    ? (view.stableDailyFeesUsd ?? view.fees24hUsd ?? 0)
    : (view.fees24hUsd ?? 0);
  return computeClmmPaperFlatFeeAccrual({
    fees24hUsd: feesDailyUsd,
    poolTvlUsd: view.tvlUsd ?? 0,
    positionSizeUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    elapsedMs,
    refreshIntervalMs: config.refreshIntervalMs,
  });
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
    markValueUsd: dlmmProPaperMarkValueUsd,
    feeAccrualUsd: dlmmProPaperFeeAccrualUsd,
    entryOverheadUsd: dlmmProPaperEntryOverheadUsd,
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
