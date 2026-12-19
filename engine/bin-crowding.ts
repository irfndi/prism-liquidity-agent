import type { ValuedBinUsd } from "./fee-capture.js";

/**
 * Bin-crowding analytics (R24B #4 + R32B #2). Pure, IO-free.
 *
 * A lucrative-looking pool can be a trap for a small position: when the bins a
 * new range would occupy already hold deep liquidity, the entrant's pro-rata
 * fee share is tiny even while TVL/APR look great. Two complementary views:
 *
 * - active-bin density: what fraction of pool value actually sits within a
 *   price window around the active bin (a dead pool with TVL parked far away
 *   looks deep but trades shallow);
 * - bin crowding: the entrant's per-bin pro-rata share across its intended
 *   range, visit-decay weighted toward the active bin (fees accrue where price
 *   visits, so contested near-active bins matter most).
 *
 * The verdict is an OPT-IN ENTER gate only. EXIT must never consult it:
 * crowding is an entry-quality fact, not a reason to hold a bleeding position.
 */

/**
 * Per-bin pro-rata share BELOW which a bin counts as contested: incumbents hold
 * more than half of the bin, so the entrant collects less than half its fees.
 */
export const BIN_CROWDING_SHARE_THRESHOLD = 0.5;

function finitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function finiteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function binUsdMap(bins: ReadonlyArray<ValuedBinUsd>): Map<number, number> {
  const map = new Map<number, number>();
  for (const bin of bins) {
    if (!Number.isInteger(bin.binId) || !finiteNonNegative(bin.usd)) continue;
    map.set(bin.binId, (map.get(bin.binId) ?? 0) + bin.usd);
  }
  return map;
}

/**
 * Share of pool value sitting inside a ±`priceWindowPct` percent price window
 * around the active bin, normalized by `binStep` (bin i trades at
 * `(1 + binStep/1e4)^(i − active)`).
 *
 * Returns 0 when inputs are degenerate. The caller necessarily also holds
 * total TVL, so a 0 here is a real "no near-active depth", not missing data.
 */
export function computeActiveBinDensity(
  bins: ReadonlyArray<ValuedBinUsd>,
  activeBinId: number,
  binStep: number,
  totalTvlUsd: number,
  priceWindowPct: number,
): number {
  if (
    !Number.isInteger(activeBinId) ||
    !finitePositive(binStep) ||
    !finitePositive(totalTvlUsd) ||
    !finitePositive(priceWindowPct)
  ) {
    return 0;
  }
  const stepFactor = 1 + binStep / 10_000;
  const window = priceWindowPct / 100;
  const lowerBound = 1 / (1 + window);
  const upperBound = 1 + window;
  let inWindowUsd = 0;
  for (const bin of bins) {
    if (!Number.isInteger(bin.binId) || !finiteNonNegative(bin.usd)) continue;
    const priceRatio = Math.pow(stepFactor, bin.binId - activeBinId);
    if (priceRatio < lowerBound || priceRatio > upperBound) continue;
    inWindowUsd += bin.usd;
  }
  return Math.min(1, inWindowUsd / totalTvlUsd);
}

/** Bin range a prospective entry would occupy. */
export interface IntendedBinRange {
  readonly lowerBinId: number;
  readonly upperBinId: number;
}

export interface BinCrowdingMetrics {
  /** Visit-decay weighted mean of per-bin pro-rata shares, 0..1. */
  readonly weightedProRataShare: number;
  /** LOWEST single-bin pro-rata share in the range (the most contested bin), 0..1. */
  readonly worstBinShare: number;
  /** Bins where incumbents hold more than half, so the entrant earns less than half. */
  readonly contestedBinCount: number;
  /** Bins the intended range spans (upper − lower + 1). */
  readonly rangeBinCount: number;
  /** Entrant's per-bin allocation used by the share math (USD). */
  readonly perBinPositionUsd: number;
}

const EMPTY_CROWDING: BinCrowdingMetrics = {
  weightedProRataShare: 0,
  worstBinShare: 0,
  contestedBinCount: 0,
  rangeBinCount: 0,
  perBinPositionUsd: 0,
};

/**
 * Per-bin pro-rata share of a prospective range, visit-decay weighted.
 *
 * For each bin in [lower, upper]:
 *   positionPerBin = positionUsd / rangeBinCount
 *   share_bin      = positionPerBin / (positionPerBin + existingBinUsd)
 *   weight_bin     = exp(−(|binId − activeBinId| − nearestRangeDistance) / horizonBins)
 *
 * `weightedProRataShare` is Σ(weight·share)/Σweight: near-active bins dominate
 * exactly as they do in fee accrual. Distances are normalized by the nearest
 * in-range bin so a range far from the active bin keeps relative weights
 * (instead of underflowing to all-zero). `worstBinShare` is the LOWEST share
 * (the most contested bin): a high average can hide one incumbent-dominated
 * bin that swallows the fees price visits most. `horizonBins`
 * is the visit scale in bins (e.g. 10 = meaningful decay over ~10 bins); any
 * finite positive value is used as-is.
 */
function validCrowdingInput(
  activeBinId: number,
  intendedRange: IntendedBinRange,
  positionUsd: number,
  horizonBins: number,
): boolean {
  const { lowerBinId, upperBinId } = intendedRange;
  if (!Number.isInteger(activeBinId)) return false;
  if (!Number.isInteger(lowerBinId) || !Number.isInteger(upperBinId)) return false;
  if (lowerBinId > upperBinId) return false;
  return finitePositive(positionUsd) && finitePositive(horizonBins);
}

export function computeBinCrowding(
  bins: ReadonlyArray<ValuedBinUsd>,
  activeBinId: number,
  intendedRange: IntendedBinRange,
  positionUsd: number,
  horizonBins: number,
): BinCrowdingMetrics {
  if (!validCrowdingInput(activeBinId, intendedRange, positionUsd, horizonBins)) {
    return EMPTY_CROWDING;
  }
  const { lowerBinId, upperBinId } = intendedRange;
  const rangeBinCount = upperBinId - lowerBinId + 1;
  const perBinPositionUsd = positionUsd / rangeBinCount;
  const existing = binUsdMap(bins);
  // Normalize by the nearest in-range distance so at least one weight is 1:
  // a range far from the active bin would otherwise underflow every weight to
  // zero and report a fabricated 0% share. An active bin INSIDE the range has
  // distance 0; an endpoint-only Math.min would go negative there and overflow
  // the exponential (Infinity/NaN) for very short horizons.
  const nearestDistance = Math.max(lowerBinId - activeBinId, activeBinId - upperBinId, 0);
  let weightedShareSum = 0;
  let weightSum = 0;
  let worstBinShare = 1;
  let contestedBinCount = 0;
  for (let binId = lowerBinId; binId <= upperBinId; binId += 1) {
    const existingUsd = existing.get(binId) ?? 0;
    const share = perBinPositionUsd / (perBinPositionUsd + existingUsd);
    const distance = Math.abs(binId - activeBinId) - nearestDistance;
    const weight = Math.exp(-distance / horizonBins);
    weightedShareSum += share * weight;
    weightSum += weight;
    if (share < worstBinShare) worstBinShare = share;
    if (share < BIN_CROWDING_SHARE_THRESHOLD) contestedBinCount += 1;
  }
  return {
    weightedProRataShare: weightSum > 0 ? weightedShareSum / weightSum : 0,
    worstBinShare,
    contestedBinCount,
    rangeBinCount,
    perBinPositionUsd,
  };
}

export interface BinCrowdingConfig {
  /** Master opt-in switch; false leaves the pool exactly as it was. */
  readonly enabled: boolean;
  /** Block below this visit-weighted share (default 0.35). */
  readonly minWeightedProRataShare?: number;
  /** Block when the most contested bin is below this share (default 0.65). */
  readonly minWorstBinShare?: number;
  /** Block when more bins than this are contested (default 4). */
  readonly maxContestedBinCount?: number;
}

export interface BinCrowdingVerdict {
  /** ENTER-only: callers must never consult this for EXIT/HOLD. */
  readonly blockEnter: boolean;
  readonly reason: string;
  readonly blockers: ReadonlyArray<string>;
}

export const BIN_CROWDING_DEFAULT_MIN_WEIGHTED_SHARE = 0.35;
export const BIN_CROWDING_DEFAULT_MIN_WORST_BIN_SHARE = 0.65;
export const BIN_CROWDING_DEFAULT_MAX_CONTESTED_BINS = 4;

function usableShare(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= 1;
}

function hasUsableCrowding(metrics: BinCrowdingMetrics): boolean {
  // A valid range always yields a strictly positive share (the entrant's own
  // per-bin allocation is part of every denominator), so rangeBinCount 0 or a
  // zero share marks unusable input rather than a real all-incumbent read.
  if (!Number.isInteger(metrics.rangeBinCount) || metrics.rangeBinCount <= 0) return false;
  if (!usableShare(metrics.weightedProRataShare)) return false;
  if (!usableShare(metrics.worstBinShare)) return false;
  return Number.isFinite(metrics.contestedBinCount) && metrics.contestedBinCount >= 0;
}

function crowdingThresholdBlockers(
  metrics: BinCrowdingMetrics,
  config: BinCrowdingConfig,
): string[] {
  const minWeighted = config.minWeightedProRataShare ?? BIN_CROWDING_DEFAULT_MIN_WEIGHTED_SHARE;
  const minWorst = config.minWorstBinShare ?? BIN_CROWDING_DEFAULT_MIN_WORST_BIN_SHARE;
  const maxContested = config.maxContestedBinCount ?? BIN_CROWDING_DEFAULT_MAX_CONTESTED_BINS;
  const blockers: string[] = [];
  if (metrics.weightedProRataShare < minWeighted) {
    blockers.push(
      `weighted pro-rata share ${(metrics.weightedProRataShare * 100).toFixed(1)}% < ${(minWeighted * 100).toFixed(1)}%`,
    );
  }
  if (metrics.worstBinShare < minWorst) {
    blockers.push(
      `worst bin share ${(metrics.worstBinShare * 100).toFixed(1)}% < ${(minWorst * 100).toFixed(1)}%`,
    );
  }
  if (metrics.contestedBinCount > maxContested) {
    blockers.push(`${metrics.contestedBinCount} contested bins > ${maxContested}`);
  }
  return blockers;
}

/**
 * Opt-in ENTER verdict. Disabled → allow (reason `disabled`). Unknown /
 * non-finite metrics → fail open: a crowding screen is a quality refinement,
 * never a fabricated rejection. EXIT is out of scope by contract.
 */
export function binCrowdingVerdict(
  metrics: BinCrowdingMetrics,
  config: BinCrowdingConfig,
): BinCrowdingVerdict {
  if (!config.enabled) return { blockEnter: false, reason: "disabled", blockers: [] };
  if (!hasUsableCrowding(metrics)) {
    return { blockEnter: false, reason: "unknown crowding metrics", blockers: [] };
  }
  const blockers = crowdingThresholdBlockers(metrics, config);
  return {
    blockEnter: blockers.length > 0,
    reason: blockers.length > 0 ? blockers.join("; ") : "bin crowding within limits",
    blockers,
  };
}
