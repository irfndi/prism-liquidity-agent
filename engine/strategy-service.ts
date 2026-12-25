import { Layer } from "effect";
import {
  StrategyService,
  type EvolvableThresholds,
  type OutcomeRecord,
  type StrategyApi,
} from "./contracts/strategy-and-risk.js";
import type {
  BinArray,
  EntryStrategySpec,
  PoolMetrics,
  PoolState,
  PriceDriftContext,
  SignalWeights,
  StatsProvider,
  StatsSource,
} from "./types.js";
import { hasCompatibleMeasuredStatsSource, hasMeasuredFees, hasMeasuredVolume } from "./types.js";
import {
  volumeAuthBelowFloor,
  volumeAuthFloorMilli,
  volumeAuthMeetsFloor,
} from "./volume-auth-floor.js";
import {
  binUtilizationAboveBps,
  binUtilizationBelowBps,
  binUtilizationThresholdBps,
} from "./bin-utilization.js";
import { usdAboveScaledThreshold, usdBelowUsdThreshold } from "./fixed-usd.js";
import { TA_ATH_BIDASK_PROXIMITY } from "./ta-signals.js";
import { isHighVolatilityForPool } from "./volatility-units.js";

export type {
  EvolvableThresholds,
  LaneOutcomeRecord,
  OutcomeRecord,
} from "./contracts/strategy-and-risk.js";

/**
 * Upper bound for the fee/IL ratio. Also the value reported when observed
 * price drift is zero (no IL measured → fees dominate by construction).
 * Replaces the old hardcoded `999` sentinel which made every fee/IL gate
 * vacuous. Kept in sync with the weightedEntryScore cap below.
 */
export const MAX_FEE_IL_RATIO = 20;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Reference half-width (bins) for the concentration multiplier: the half-range
 * the adapter fetches around the active bin. Liquidity squeezed into a
 * narrower effective width experiences amplified IL per unit of price drift.
 */
const CONCENTRATION_REFERENCE_HALF_WIDTH = 20;
const MAX_CONCENTRATION_MULTIPLIER = 10;

/** Assumed daily drift per unit of bin step when no price history exists yet. */
const BIN_STEP_DRIFT_PROXY_PER_DAY = 10;

/** IL fraction of a full-range LP position after price moves by ratio r. */
export function impermanentLossFraction(priceRatio: number): number {
  return Math.abs((2 * Math.sqrt(priceRatio)) / (1 + priceRatio) - 1);
}

interface BinStats {
  readonly concentrationMultiplier: number;
  readonly activeCount: number;
  readonly anyStocked: boolean;
}

interface CachedBinStats {
  readonly bins: BinArray["bins"];
  readonly activeBinId: number;
  readonly reservesKnown: boolean | undefined;
  readonly binCount: number;
  readonly stats: BinStats;
}

/**
 * Identity-keyed memo for {@link computeBinStats}. A `BinArray` is an
 * immutable fetched DTO: the adapter builds fresh bin objects per fetch and
 * never mutates them in place (its memo replaces whole entries), and replay
 * ticks are immutable per tick. The same object is nevertheless scanned
 * repeatedly within one cycle — snapshot capture calls
 * `computeBinUtilization`, then `computeMetrics` rescans for concentration —
 * and parameter sweeps re-score one loaded history many times. The guards
 * compare the bins-array identity, its length, `activeBinId`, and
 * `reservesKnown`, so replacing the bins array or moving the active bin
 * recomputes; in-place field edits on individual bin objects are outside
 * the DTO contract (no producer does this).
 */
const binStatsCache = new WeakMap<BinArray, CachedBinStats>();

/**
 * Single-pass bin-array scan shared by computeMetrics: liquidity-weighted
 * concentration multiplier, stocked-bin count for utilization, and the
 * stocked-bin indicator for binUtilizationKnown. The previous implementation
 * walked the bins three times per pool (filter allocation + .some + IL scan).
 */
function computeBinStats(binArray: BinArray): BinStats {
  const cached = binStatsCache.get(binArray);
  if (
    cached !== undefined &&
    cached.bins === binArray.bins &&
    cached.activeBinId === binArray.activeBinId &&
    cached.reservesKnown === binArray.reservesKnown &&
    cached.binCount === binArray.bins.length
  ) {
    return cached.stats;
  }
  const stats = scanBinStats(binArray);
  binStatsCache.set(binArray, {
    bins: binArray.bins,
    activeBinId: binArray.activeBinId,
    reservesKnown: binArray.reservesKnown,
    binCount: binArray.bins.length,
    stats,
  });
  return stats;
}

function scanBinStats(binArray: BinArray): BinStats {
  if (binArray.reservesKnown === false) {
    return { concentrationMultiplier: 1, activeCount: 0, anyStocked: false };
  }
  let weightSum = 0;
  let distanceSum = 0;
  let activeCount = 0;
  let anyStocked = false;
  for (const b of binArray.bins) {
    const weight = Number(b.liquiditySupply);
    if (Number.isFinite(weight) && weight > 0) {
      weightSum += weight;
      distanceSum += weight * Math.abs(b.binId - binArray.activeBinId);
      // Positive liquiditySupply implies the bin is stocked: avoid the
      // bigint comparisons on the common populated-bin path.
      activeCount += 1;
      anyStocked = true;
    } else if (b.reserveX > 0n || b.reserveY > 0n || b.liquiditySupply > 0n) {
      activeCount += 1;
      anyStocked = true;
    }
  }
  let concentrationMultiplier = 1;
  if (weightSum > 0) {
    const effectiveHalfWidth = Math.max(distanceSum / weightSum, 1);
    concentrationMultiplier = Math.min(
      Math.max(CONCENTRATION_REFERENCE_HALF_WIDTH / effectiveHalfWidth, 1),
      MAX_CONCENTRATION_MULTIPLIER,
    );
  }
  return { concentrationMultiplier, activeCount, anyStocked };
}

/**
 * Liquidity-weighted mean distance (in bins) of stocked bins from the active
 * bin, expressed as an IL amplification factor vs the reference half-width.
 * Returns 1 when bin reserves are unknown or no bin holds liquidity.
 */
export function computeConcentrationMultiplier(binArray: BinArray): number {
  return computeBinStats(binArray).concentrationMultiplier;
}

/**
 * Estimated daily impermanent loss in USD for liquidity in this pool.
 *
 * Primary model (price history available): take the per-cycle endpoint drift
 * r = price/prevPrice, convert to the full-range IL fraction, scale to a day
 * by the number of elapsed-cycle equivalents, and amplify by the liquidity
 * concentration multiplier. This is a conservative upper-bound ranking
 * signal: it assumes every cycle drifts like the last one and ignores
 * intra-cycle mean reversion.
 *
 * Fallback (first cycle after startup — no previous snapshot): assume a daily
 * drift of BIN_STEP_DRIFT_PROXY_PER_DAY × binStep, so the estimate still
 * varies across pools with different volatility profiles instead of
 * collapsing to the old `/365`-amortized ~0 that produced the 999 sentinel.
 */
export function estimateDailyIlUsd(
  pool: PoolState,
  binArray: BinArray,
  priceDrift?: PriceDriftContext,
): number {
  return estimateDailyIlUsdWithConcentration(
    pool,
    binArray,
    priceDrift,
    computeConcentrationMultiplier(binArray),
  );
}

function estimateDailyIlUsdWithConcentration(
  pool: PoolState,
  binArray: BinArray,
  priceDrift: PriceDriftContext | undefined,
  concentration: number,
): number {
  const previousPrice = priceDrift?.previousPrice;
  const previousTimestamp = priceDrift?.previousTimestamp;
  const hasDrift =
    previousPrice !== undefined &&
    previousPrice > 0 &&
    previousTimestamp !== undefined &&
    pool.timestamp > previousTimestamp &&
    pool.currentPrice > 0;

  if (hasDrift) {
    const ratio = Math.min(Math.max(pool.currentPrice / previousPrice, 0.5), 2);
    const elapsedMs = pool.timestamp - previousTimestamp;
    const cyclesPerDay = MS_PER_DAY / elapsedMs;
    const ilDailyFraction = impermanentLossFraction(ratio) * cyclesPerDay * concentration;
    return pool.tvlUsd * ilDailyFraction;
  }

  const binStepBps = binArray.binStep ?? pool.binStep ?? 10;
  const assumedDailyDrift = (binStepBps / 10_000) * BIN_STEP_DRIFT_PROXY_PER_DAY;
  const ilDailyFraction = impermanentLossFraction(1 + assumedDailyDrift) * concentration;
  return pool.tvlUsd * ilDailyFraction;
}

function feeIlRatioFromIlDailyUsd(pool: PoolState, estimatedIlDailyUsd: number): number {
  if (estimatedIlDailyUsd <= 0) return pool.fees24hUsd > 0 ? MAX_FEE_IL_RATIO : 0;
  return Math.min(pool.fees24hUsd / estimatedIlDailyUsd, MAX_FEE_IL_RATIO);
}

function feeIlRatioFromBinStats(
  pool: PoolState,
  binArray: BinArray,
  priceDrift: PriceDriftContext | undefined,
  binStats: BinStats,
): number {
  if (pool.tvlUsd === 0) return 0;
  const estimatedIlDailyUsd = estimateDailyIlUsdWithConcentration(
    pool,
    binArray,
    priceDrift,
    binStats.concentrationMultiplier,
  );
  return feeIlRatioFromIlDailyUsd(pool, estimatedIlDailyUsd);
}

function isValidCaptureOverride(captured: number | undefined): captured is number {
  return captured != null && Number.isFinite(captured) && captured >= 0 && captured <= 1;
}

function resolveBinUtilization(
  binArray: BinArray,
  binStats: BinStats,
  capturedOverride: number | undefined,
  hasCaptureOverride: boolean,
): number {
  if (binArray.reservesKnown === false) return 0;
  if (binArray.bins.length === 0) {
    return hasCaptureOverride && capturedOverride !== undefined ? capturedOverride : 0;
  }
  return binStats.activeCount / binArray.bins.length;
}

/** Integer stocked-bin/total counts for the utilization gates, or null when
 *  no counts exist (unknown reserves, empty bin array / replay capture). */
export function binArrayUtilizationCounts(
  binArray: BinArray,
): { readonly activeCount: number; readonly totalBins: number } | null {
  if (binArray.reservesKnown === false) return null;
  const totalBins = binArray.bins.length;
  if (totalBins === 0) return null;
  return { activeCount: computeBinStats(binArray).activeCount, totalBins };
}

/**
 * Bin offset for a below-market entry anchor: how many bins DOWN from the
 * active bin a dipPct target sits. DLMM bins are geometric steps of
 * (1 + binStep/1e4) per bin, so offset = ln(1 - dipPct) / ln(1 + binStep/1e4)
 * — negative (below market). Rounding keeps the anchor within one bin of the
 * target: e.g. binStep 100, dip 12% -> -13 bins (~-12.2%). Zero when the
 * dip is 0 or the bin step is degenerate.
 */
export function dipOffsetBinsForPct(binStep: number, dipPct: number): number {
  if (
    dipPct <= 0 ||
    dipPct >= 1 || // ln(1 - 1) = -Infinity; > 1 = NaN
    !Number.isFinite(dipPct) ||
    !Number.isFinite(binStep) ||
    binStep <= 0
  ) {
    return 0;
  }
  const step = 1 + binStep / 10_000;
  return Math.round(Math.log(1 - dipPct) / Math.log(step));
}

function computeTvlVelocity(
  pool: PoolState,
  previousTvlUsd: number,
  previousStatsSource?: StatsSource,
  previousStatsProvider?: StatsProvider,
): number {
  // Both the trust tag AND the producer must agree: the shared "geckoterminal"
  // tag covers two providers that measure TVL differently, so a fail-through
  // from DexScreener to GeckoTerminal would otherwise bank the methodology gap
  // as a real TVL move into the capital-protection exit.
  if (
    !hasCompatibleMeasuredStatsSource(
      { source: pool.statsSource, provider: pool.statsProvider },
      { source: previousStatsSource, provider: previousStatsProvider },
    )
  ) {
    return 0;
  }
  if (!(Number.isFinite(pool.tvlUsd) && pool.tvlUsd > 0)) return 0;
  if (!(Number.isFinite(previousTvlUsd) && previousTvlUsd > 0)) return 0;
  return (pool.tvlUsd - previousTvlUsd) / previousTvlUsd;
}

/** Basis-point band for the measured volume-authenticity fee-rate outlier check. */
const VOLUME_AUTH_FEE_RATE_LOWER_BPS = 2; // 0.0002 fraction
const VOLUME_AUTH_FEE_RATE_DEFAULT_UPPER_BPS = 200; // 2% fallback when pool fee config is unknown
const VOLUME_AUTH_FEE_RATE_HEADROOM_BPS = 100; // 1pp tolerance for blended 24h vs point-in-time dynamic fee

/**
 * Configured upper bound on measured fees/volume (in basis points):
 * `max(2%, baseFeeRate + dynamicFeePct + 1pp)` when the pool carries exact
 * fee metadata, else the legacy 2% ceiling. BinStep-100 pools have a 2% base
 * fee PLUS a dynamic component, so a hardcoded 2% ceiling would penalize
 * legitimate high-fee pools down to exactly 0.8 and silently fail the
 * `volumeAuth >= ENTRY_VOLUME_AUTH_MIN` candidate gate. The 1pp headroom covers the mismatch
 * between 24h blended fees/volume and the current point-in-time dynamic fee.
 */
interface VolumeAuthFeeRateCeiling {
  readonly hasConfig: boolean;
  readonly upperBps: number;
  readonly baseBps: number;
  readonly dynamicBps: number;
}

function positiveFiniteOrNull(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || !(value > 0)) return null;
  return value;
}

/**
 * Fee-rate outlier band (bps) for measured fees/volume: the operator ceiling
 * respects configured fee metadata (`max(2%, base + dynamic + 1pp)`) and falls
 * back to the legacy 2% ceiling when unknown. Lean `volume_auth_fee_rate_ceiling_bps`.
 */
export function volumeAuthFeeRateCeilingBps(
  hasConfig: boolean,
  baseBps: number,
  dynamicBps: number,
): number {
  if (!hasConfig) return VOLUME_AUTH_FEE_RATE_DEFAULT_UPPER_BPS;
  return Math.max(
    VOLUME_AUTH_FEE_RATE_DEFAULT_UPPER_BPS,
    baseBps + dynamicBps + VOLUME_AUTH_FEE_RATE_HEADROOM_BPS,
  );
}

/**
 * Fee-rate outlier predicate: only measured fees can be an outlier; a rate
 * below the 2 bps lower floor or above the configured ceiling is flagged.
 * Lean `volume_auth_fee_rate_outlier`.
 */
export function volumeAuthFeeRateOutlier(
  measured: boolean,
  feeBps: number,
  hasConfig: boolean,
  baseBps: number,
  dynamicBps: number,
): boolean {
  return (
    measured &&
    (feeBps < VOLUME_AUTH_FEE_RATE_LOWER_BPS ||
      volumeAuthFeeRateCeilingBps(hasConfig, baseBps, dynamicBps) < feeBps)
  );
}

function resolveVolumeAuthFeeRateCeiling(pool: PoolState): VolumeAuthFeeRateCeiling {
  const baseRateField = positiveFiniteOrNull(pool.baseFeeRate);
  const basePctField = positiveFiniteOrNull(pool.baseFeePct);
  const baseRate = baseRateField ?? (basePctField === null ? null : basePctField / 100);
  if (baseRate === null) {
    return {
      hasConfig: false,
      upperBps: volumeAuthFeeRateCeilingBps(false, 0, 0),
      baseBps: 0,
      dynamicBps: 0,
    };
  }
  const baseBps = Math.round(baseRate * 10_000);
  const dynamic = positiveFiniteOrNull(pool.dynamicFeePct);
  const dynamicBps = dynamic === null ? 0 : Math.round(dynamic * 100);
  return {
    hasConfig: true,
    baseBps,
    dynamicBps,
    upperBps: volumeAuthFeeRateCeilingBps(true, baseBps, dynamicBps),
  };
}

export const DLMMStrategy: StrategyApi = {
  computeMetrics(
    pool: PoolState,
    binArray: BinArray,
    previousTvlUsd: number,
    priceDrift?: PriceDriftContext,
    previousStatsSource?: StatsSource,
    previousStatsProvider?: StatsProvider,
  ): PoolMetrics {
    const tvlVelocity = computeTvlVelocity(
      pool,
      previousTvlUsd,
      previousStatsSource,
      previousStatsProvider,
    );
    const binStats = computeBinStats(binArray);
    const feeIlRatio = feeIlRatioFromBinStats(pool, binArray, priceDrift, binStats);
    // Fees are MEASURED only under the Data API (real per-pool fee data) — the
    // same definition as hasMeasuredFees below. Gecko's fees are a binStep
    // base-rate MODEL, so the fee-rate-band component of volume authenticity
    // must be skipped for gecko (feesMeasured=false); the real volume/TVL
    // components stay.
    const volumeAuthenticity = DLMMStrategy.checkVolumeAuthenticity(
      pool,
      pool.statsSource === "datapi",
    );
    // Capture-time scalar (v30) counts as measured utilization for replay
    // ticks whose stored bin array is the lightweight empty-bins form:
    // the value WAS computed from full bins live (BR12 calibration).
    const capturedOverride = binArray.binUtilizationOverride;
    const hasCaptureOverride = isValidCaptureOverride(capturedOverride);
    const binUtilization = resolveBinUtilization(
      binArray,
      binStats,
      capturedOverride,
      hasCaptureOverride,
    );
    const binCounts = binArrayUtilizationCounts(binArray);

    return {
      pool,
      binArray,
      tvlVelocity,
      feeIlRatio,
      volumeAuthenticity: volumeAuthenticity.score,
      volumeAuthenticityMilli:
        volumeAuthenticity.scoreMilli ?? Math.round(volumeAuthenticity.score * 1000),
      binUtilization,
      binUtilizationActive: binCounts?.activeCount,
      binUtilizationTotal: binCounts?.totalBins,
      // Provenance SPLIT by what each source actually measures (derived via
      // hasMeasuredVolume / hasMeasuredFees — never stored as booleans):
      // - Volume + TVL are REAL under BOTH datapi and geckoterminal, so
      //   hasMeasuredVolume treats either as measured; only heuristic
      //   (fabricated) volume is unknown.
      // - Fees are MEASURED only under datapi (real per-pool fee data).
      //   GeckoTerminal's `pool_fee_percentage` is null for every CL pool, so
      //   gecko fees are a binStep base-rate MODEL applied to real volume —
      //   hasMeasuredFees is datapi-only, and every fee-driven consumer of the
      //   ratio — the fee/IL < 0.5 EXIT, the [fee-il-gate] hard ENTER floor, the
      //   ×1.5 candidate requirement, the weightedEntryScore fee term, and paper
      //   fee accrual — SKIPS the modeled gecko ratio rather than acting on it.
      //   Modeling is not a safe directional bet: the Data API exposes per-pool
      //   baseFeePct, so the generic binStep model can OVERSTATE a pool's base fee
      //   and the modeled ratio can OVERSTATE economics — the ratio is EXCLUDED
      //   from every ENTER gate (neither helps nor hurts), not trusted
      //   conservatively. A high-quality gecko pool still ENTERs via the measured
      //   volume / bin-util / TVL candidate conditions (its volume IS real).
      // - Heuristic/unknown knows nothing — fabricated values would
      //   just re-validate their own assumptions, so no gate touches them.
      provenance: pool.statsSource ?? "unknown",
      // Known requires STOCKED bins, not just reservesKnown: with no stocked
      // bin the concentration multiplier falls back to its minimum (1×),
      // understating IL and inflating fee/IL — the exact failure the
      // fee/IL-EXIT bin guard exists to prevent. No stocked bins → unknown.
      binUtilizationKnown:
        binArray.reservesKnown !== false && (hasCaptureOverride || binStats.anyStocked),
      // Farm APR only flows from the Data API overlay: a pool with a farm but
      // an unknown APR reports 0 (known farm, no rate), non-farm/unknown null.
      farmAprPct: pool.hasFarm === true ? (pool.farmAprPct ?? 0) : null,
    };
  },

  computeFeeIlRatio(pool: PoolState, binArray: BinArray, priceDrift?: PriceDriftContext): number {
    if (pool.tvlUsd === 0) return 0;
    return feeIlRatioFromIlDailyUsd(pool, estimateDailyIlUsd(pool, binArray, priceDrift));
  },

  checkVolumeAuthenticity(pool: PoolState, feesMeasured: boolean): VolumeAuthResult {
    const flags: string[] = [];
    // The score is a discrete sum of fixed penalties (1.00 / 0.85 / 0.80 /
    // 0.70 / 0.65 / …). Accumulate in integer milli-units so an inclusive
    // floor comparison sees the exact tier — subtracting 0.15 and 0.2 from
    // 1.0 in binary floats yields 0.6499999999999999, which would miss a
    // 0.65 floor.
    let scoreMilli = 1000;

    if (pool.tvlUsd === 0) {
      return { score: 0, scoreMilli: 0, flags: ["zero-tvl"] };
    }

    const volTvlRatio = pool.volume24hUsd / pool.tvlUsd;

    // Healthy DLMM turnover (5x–30x) is where fee yield outruns IL and swap
    // drag; the old >10x/>5x tiers hard-killed every high-turnover pool at
    // the default 0.85 ENTER floor. Penalize only true wash extremes:
    // 30x–50x is elevated (-100 → 0.90, still >= 0.85 unless compounded),
    // above 50x is suspicious (-300 → 0.70, below the default 0.85 floor).
    if (volTvlRatio > 50) {
      scoreMilli -= 300;
      flags.push(`vol/tvl=${volTvlRatio.toFixed(1)}x (suspicious)`);
    } else if (volTvlRatio > 30) {
      scoreMilli -= 100;
      flags.push(`vol/tvl=${volTvlRatio.toFixed(1)}x (elevated)`);
    }

    // Fee-rate band consumes fees24hUsd, so run it ONLY when fees are MEASURED
    // (Data API real per-pool fees). Under gecko/heuristic, fees are the generic
    // binStep base-rate MODEL (0.0025 + binStep/1e4), which exceeds this 2% upper
    // band for high-binStep pools (binStep > 175): the 0.2 penalty below would then
    // subtract from REAL volume authenticity and falsely push an otherwise-valid
    // pool under the `volumeAuth >= ENTRY_VOLUME_AUTH_MIN` ENTER gate (or an evolved threshold
    // into a volume-auth EXIT). Modeled fee rates must never influence authenticity
    // — in either direction — so the component is skipped when fees are unmeasured.
    // The vol/tvl and low-tvl-wash components remain: they are real under gecko
    // (real volume + real reserve TVL).
    if (feesMeasured && pool.volume24hUsd > 0) {
      const feeRateBps = Math.round((pool.fees24hUsd / pool.volume24hUsd) * 10_000);
      const ceiling = resolveVolumeAuthFeeRateCeiling(pool);
      if (
        volumeAuthFeeRateOutlier(
          true,
          feeRateBps,
          ceiling.hasConfig,
          ceiling.baseBps,
          ceiling.dynamicBps,
        )
      ) {
        scoreMilli -= 200;
        flags.push(
          `fee-rate=${(feeRateBps / 100).toFixed(4)}% (outlier; upper ${(ceiling.upperBps / 100).toFixed(2)}%)`,
        );
      }
    }

    if (pool.tvlUsd < 5000 && pool.volume24hUsd > 100000) {
      scoreMilli -= 500;
      flags.push("low-tvl high-volume (possible wash)");
    }

    const clampedMilli = Math.max(0, scoreMilli);
    return { score: clampedMilli / 1000, scoreMilli: clampedMilli, flags };
  },

  computeBinUtilization(binArray: BinArray): number {
    // Unknown reserves must report 0 (and binUtilizationKnown=false upstream)
    // — never fabricate 1.0 from synthetic bins.
    if (binArray.reservesKnown === false) return 0;

    const total = binArray.bins.length;
    if (total === 0) {
      // Replay ticks from routine snapshots carry no bins but may carry the
      // capture-time scalar (v30) — that value WAS measured live from full
      // bins, so it is the honest utilization, not a fabrication.
      const captured = binArray.binUtilizationOverride;
      return isValidCaptureOverride(captured) ? captured : 0;
    }

    // Reuse the shared single-pass scan (memoized per BinArray): its
    // stocked-bin count is the same OR-of-reserves/supply predicate, so
    // snapshot capture followed by computeMetrics scans the bins once.
    return computeBinStats(binArray).activeCount / total;
  },

  recommendBinRange(
    activeBinId: number,
    binStep: number,
    halfWidthOverride?: number,
    dipOffsetBins = 0,
  ): BinRange {
    const halfWidth = halfWidthOverride ?? baselineHalfWidthForBinStep(binStep);
    // dipOffsetBins shifts the WHOLE range below the active bin (negative =
    // below market): the Heart Attack bid ladder. The deposit fills on a
    // shakeout instead of chasing the active price.
    return {
      lowerBinId: activeBinId - halfWidth + dipOffsetBins,
      upperBinId: activeBinId + halfWidth + dipOffsetBins,
    };
  },

  passesPreFilter(
    pool: PoolState,
    authScore: number,
    binUtilization: number,
    minTvlUsd: number,
    minAuthScore: number,
    minBinUtilization: number,
    authKnown = true,
    binUtilizationKnown = true,
    authMilli?: number,
    binUtilActive?: number,
    binUtilTotal?: number,
  ): boolean {
    return (
      preFilterFailures({
        tvlUsd: pool.tvlUsd,
        tvlUsdMicro: pool.tvlUsdMicro,
        authScore,
        binUtilization,
        minTvlUsd,
        minAuthScore,
        minBinUtilization,
        authKnown,
        binUtilizationKnown,
        authMilli,
        binUtilizationActive: binUtilActive,
        binUtilizationTotal: binUtilTotal,
      }).length === 0
    );
  },
};

/**
 * Every reason the entry pre-filter rejects a pool, in evaluation order (empty
 * = the pool passes). `passesPreFilter` is derived from this, so the gate and
 * its diagnostics can never disagree — a bare "failed entry pre-filter" log
 * line left rejected pools undiagnosable, which is exactly what blocks tuning
 * the opportunity set.
 */
/** Pre-filter TVL reason, or null when the pool clears both the measurable
 *  and floor checks (F8: integer compare over micro-USD). */
function tvlPreFilterReason(source: {
  readonly tvlUsd: number;
  readonly tvlUsdMicro?: number | undefined;
  readonly minTvlUsd: number;
}): string | null {
  if (!(source.tvlUsd > 0)) return `tvl-usd 0 is not measurable`;
  const below = usdBelowUsdThreshold(source.tvlUsd, source.tvlUsdMicro, source.minTvlUsd);
  return below ? `tvl-usd ${source.tvlUsd.toFixed(2)} < min ${source.minTvlUsd}` : null;
}

export function preFilterFailures(input: {
  readonly tvlUsd: number;
  /** Fixed-point micro-USD TVL (F8); absent rows quantize `tvlUsd` here. */
  readonly tvlUsdMicro?: number | undefined;
  readonly authScore: number;
  readonly binUtilization: number;
  readonly minTvlUsd: number;
  readonly minAuthScore: number;
  readonly minBinUtilization: number;
  readonly authKnown?: boolean | undefined;
  readonly binUtilizationKnown?: boolean | undefined;
  readonly authMilli?: number | undefined;
  readonly binUtilizationActive?: number | undefined;
  readonly binUtilizationTotal?: number | undefined;
}): string[] {
  const reasons: string[] = [];
  const tvlReason = tvlPreFilterReason(input);
  if (tvlReason !== null) reasons.push(tvlReason);
  // Unknown metrics skip their gate (a warning is logged by the caller); they
  // must neither auto-pass nor auto-fail the pre-filter.
  const authBelow =
    input.authMilli !== undefined
      ? volumeAuthBelowFloor(input.authMilli, volumeAuthFloorMilli(input.minAuthScore))
      : input.authScore < input.minAuthScore;
  if (input.authKnown !== false && authBelow) {
    reasons.push(`volume-auth ${input.authScore.toFixed(3)} < min ${input.minAuthScore}`);
  }
  const binUtilizationBelow =
    input.binUtilizationActive !== undefined && input.binUtilizationTotal !== undefined
      ? binUtilizationBelowBps(
          input.binUtilizationActive,
          input.binUtilizationTotal,
          binUtilizationThresholdBps(input.minBinUtilization),
        )
      : input.binUtilization < input.minBinUtilization;
  if (input.binUtilizationKnown !== false && binUtilizationBelow) {
    reasons.push(
      `bin-utilization ${input.binUtilization.toFixed(3)} < min ${input.minBinUtilization}`,
    );
  }
  return reasons;
}

export const StrategyLive = Layer.succeed(StrategyService, StrategyService.of(DLMMStrategy));

// ─── F2: Volatility-adjusted range sizing ────────────────────────────────────

/**
 * Sample standard deviation of the active bin over recent snapshots. Returns 0
 * for empty or single-point series. Used as the "high-vol" detector.
 */
export function computeBinVolatilityStddev(activeBins: ReadonlyArray<number>): number {
  if (activeBins.length < 2) return 0;
  const mean = activeBins.reduce((s, v) => s + v, 0) / activeBins.length;
  const variance =
    activeBins.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (activeBins.length - 1);
  return Math.sqrt(variance);
}

/** Returns true when the stddev of recent bin moves exceeds the configured threshold. */
export function isHighVolatility(stddev: number, threshold: number): boolean {
  return stddev >= threshold;
}

/**
 * Pick a bin-range half-width based on the bin step, widened when the pool is
 * currently in a high-volatility regime. High-vol gets a much wider range to
 * avoid constant rebalancing. The widened width comes from the caller-supplied
 * `wideHalfWidth` so users can tune it via VOLATILITY_WIDE_HALF_WIDTH_BINS.
 * `baseHalfWidthOverride` (Wave 9) replaces the binStep-tier base when
 * ENTRY_RANGE_HALF_WIDTH_BINS is set.
 */
export function recommendBinRangeForVolatility(
  activeBinId: number,
  binStep: number,
  highVolatility: boolean,
  wideHalfWidth = 50,
  baseHalfWidthOverride?: number,
): VolatilityBinRange {
  const baseHalfWidth = baseHalfWidthOverride ?? baselineHalfWidthForBinStep(binStep);
  const halfWidth = highVolatility ? Math.max(baseHalfWidth * 2, wideHalfWidth) : baseHalfWidth;
  return {
    lowerBinId: activeBinId - halfWidth,
    upperBinId: activeBinId + halfWidth,
    halfWidth,
  };
}

// ─── Wave 9: Volatility-adaptive range width ─────────────────────────────────

/** σ of active-bin moves at which the baseline half-width is calibrated. */
export const ADAPTIVE_RANGE_REFERENCE_STDDEV = 2;
/** Calm-market floor: adaptation never tightens below half the baseline. */
export const ADAPTIVE_RANGE_MIN_MULTIPLIER = 0.5;
/** High-vol ceiling: adaptation never widens beyond 2× the baseline. */
export const ADAPTIVE_RANGE_MAX_MULTIPLIER = 2;
/** Sane floor — narrower ranges churn out-of-range within a cycle or two. */
export const MIN_ADAPTIVE_HALF_WIDTH_BINS = 5;
/**
 * Hard ceiling on total position width (bins), independent of every other
 * clamp in resolveRangeHalfWidth. The Meteora DLMM program sizes a position
 * account for its own DEFAULT_BIN_PER_POSITION (70 bins) at
 * InitializePosition; a wider request forces the program to grow the account
 * further within that SAME instruction, and that growth is bounded by
 * Solana's per-instruction account-realloc limit.
 *
 * Live incident 2026-09-14: a resolved half-width of 75 (width 151, binStep
 * 200, measured volatility pushing the adaptive multiplier to its ceiling)
 * failed on-chain — "Account data size realloc limited to 10240 in inner
 * instructions" during InitializePosition. Every position this engine has
 * ever successfully opened live tops out at width 69, one bin under this
 * ceiling; nothing wider has ever landed. The engine does not implement the
 * SDK's extended/multi-account position path
 * (chunkBinRangeIntoExtendedPositions et al.), so this is a hard cap, not a
 * tunable — reaching wider ranges needs that separate capability.
 */
export const MAX_SINGLE_POSITION_WIDTH_BINS = 70;

/**
 * Static baseline range half-width (bins each side) by bin step. Coarser pools
 * (larger binStep) get narrower ranges because each bin spans more price. This
 * is the pre-Wave-9 hardcoded 25/20/15 tiering, now the default base that
 * ENTRY_RANGE_HALF_WIDTH_BINS overrides and Wave 9 adaptation scales.
 */
export function baselineHalfWidthForBinStep(binStep: number): number {
  return binStep <= 10 ? 25 : binStep <= 25 ? 20 : 15;
}

/**
 * Bin half-width needed for the range to span at least `pct` percent of price
 * on each side of the active bin. DLMM bins are geometric steps of
 * (1 + binStep/1e4), so the number of bins to move price by factor (1+pct/100)
 * is ln(1+pct/100) / ln(1+binStep/1e4). Returns 0 when pct is non-positive or
 * the bin step is degenerate.
 *
 * Why this exists: the binStep-tier baseline (25/20/15) is calibrated for
 * coarse pools, but on fine-binStep pools (SOL/USDC at binStep 4, JitoSOL/SOL
 * at binStep 1) 25 bins span only ~±1% of price. A pool whose realized swing is
 * far larger then spends nearly all its time OUT of range, bleeding unbounded
 * IL. A fixed price-coverage floor lifts those fine-bin pools to a range that
 * actually holds the price path, without touching coarse pools (where 25 bins
 * already span 5-13%).
 */
export function halfWidthForPriceCoveragePct(binStep: number, pct: number): number {
  if (!(pct > 0) || !Number.isFinite(pct) || !Number.isFinite(binStep) || binStep <= 0) {
    return 0;
  }
  const step = 1 + binStep / 10_000;
  return Math.max(0, Math.ceil(Math.log(1 + pct / 100) / Math.log(step)));
}

/**
 * Resolve the range half-width (bins each side) for entries and rebalances.
 *
 * Base: `configuredBaseHalfWidth` (ENTRY_RANGE_HALF_WIDTH_BINS) when > 0, else
 * the binStep tier. When `adaptiveEnabled` (VOLATILITY_ADAPTIVE_RANGES) and
 * realized volatility has been measured, the base scales with
 *
 *   clamp(σ / ADAPTIVE_RANGE_REFERENCE_STDDEV, MIN_MULTIPLIER, MAX_MULTIPLIER)
 *
 * so high-vol regimes get wider ranges (fewer forced rebalances) and calm
 * regimes get narrower ones (fee concentration). The result is always clamped
 * to [MIN_ADAPTIVE_HALF_WIDTH_BINS, floor(maxFullRangeBins / 2)] so the full
 * range never exceeds the MAX_REBALANCE_RANGE_BINS risk cap.
 *
 * `minPriceCoveragePct` (MIN_RANGE_HALF_WIDTH_PCT): when > 0, the resolved
 * half-width is never narrower than the bins needed to span that percent of
 * price each side (see halfWidthForPriceCoveragePct). This is the profitability
 * floor for fine-binStep pools — the σ-scaled model caps at base × 2, which on
 * a binStep-4 pool is only ~±2% price, far too narrow to hold a 40%+ swing.
 * The floor is still bounded by the halfCap, so it can never exceed the risk
 * cap.
 *
 * Warmup: σ <= 0 means fewer than 2 bin snapshots (cold start) or a perfectly
 * flat pool — both return the bounded baseline, never a fabricated jump.
 *
 * On-chain safety: halfCap additionally never exceeds
 * MAX_SINGLE_POSITION_WIDTH_BINS's half — no other clamp above (the risk cap,
 * the price-coverage floor, an explicit env override) can push the result
 * past what a single InitializePosition call can actually create.
 */
export function resolveRangeHalfWidth(args: {
  readonly binStep: number;
  readonly configuredBaseHalfWidth: number;
  readonly adaptiveEnabled: boolean;
  readonly volatilityStddev: number;
  readonly maxFullRangeBins: number;
  readonly minPriceCoveragePct?: number;
}): number {
  const base =
    args.configuredBaseHalfWidth > 0
      ? args.configuredBaseHalfWidth
      : baselineHalfWidthForBinStep(args.binStep);
  const maxSinglePositionHalfWidth = Math.floor((MAX_SINGLE_POSITION_WIDTH_BINS - 1) / 2);
  const halfCap = Math.min(
    Math.max(1, Math.floor(args.maxFullRangeBins / 2)),
    maxSinglePositionHalfWidth,
  );
  const effectiveMin = Math.min(MIN_ADAPTIVE_HALF_WIDTH_BINS, halfCap);
  // Price-coverage floor: the bins needed to span `minPriceCoveragePct`
  // percent each side, bounded by the half-cap. Never applies when the knob is
  // off (pct <= 0) or the floor would exceed the risk cap.
  const coverageWidth = halfWidthForPriceCoveragePct(args.binStep, args.minPriceCoveragePct ?? 0);
  const coverageFloor = coverageWidth > 0 ? Math.min(halfCap, coverageWidth) : 0;
  const effectiveBase = Math.max(base, coverageFloor);
  if (
    !args.adaptiveEnabled ||
    !Number.isFinite(args.volatilityStddev) ||
    args.volatilityStddev <= 0
  ) {
    return Math.min(halfCap, Math.max(effectiveMin, effectiveBase));
  }
  const rawMultiplier = args.volatilityStddev / ADAPTIVE_RANGE_REFERENCE_STDDEV;
  const multiplier = Math.min(
    ADAPTIVE_RANGE_MAX_MULTIPLIER,
    Math.max(ADAPTIVE_RANGE_MIN_MULTIPLIER, rawMultiplier),
  );
  const scaled = Math.round(effectiveBase * multiplier);
  // The coverage floor is a floor on the RESULT, not just on the base: calm-
  // regime adaptation legitimately halves the base, but it must never undo the
  // price-coverage protection (that would re-open the unbounded-IL hole on
  // fine-binStep pools the floor was added to close).
  return Math.min(halfCap, Math.max(effectiveMin, coverageFloor, scaled));
}

// ─── Entry strategy shape regime pick (ENTRY_STRATEGY_TYPE=auto) ─────────────

/**
 * Pick a DLMM deposit distribution from recent pool regime signals. Only used
 * when ENTRY_STRATEGY_TYPE=auto; any concrete configured shape bypasses this.
 *
 * Heuristic:
 * - Price at/near ATH (`athProximity` ≥ threshold, TA lane) → `bidask`:
 *   at the top, capture both the drop and the recovery (AMA ATH play).
 * - A dominant trend (|net drift| ≥ max(3 bins, 2σ) over the lookback window)
 *   → `bidask`, whose edge-weighted distribution leans into directional moves.
 * - High-volatility chop (σ ≥ highVolThreshold, no dominant trend) → `spot`,
 *   the uniform, most rebalance-tolerant distribution.
 * - At Fib/Bollinger support in a calm regime → `spot` (support-zone range).
 * - Calm / mean-reverting (default, including no history yet) → `curve`,
 *   concentrated around the active bin for maximum fee capture.
 */
export function recommendStrategy(args: {
  readonly volatilityStddev: number;
  /** Legacy raw-bin threshold (or price-bps threshold when `binStep` absent). */
  readonly highVolThreshold?: number | undefined;
  readonly netDriftBins: number;
  readonly athProximity?: number | null | undefined;
  readonly athBidaskThreshold?: number | undefined;
  readonly atSupport?: boolean | undefined;
  /** Pool bin step (bps per bin): enables scale-invariant price-bps comparison. */
  readonly binStep?: number | undefined;
  /** Normalized price-bps threshold (`VOLATILITY_EXIT_PRICE_BPS`). */
  readonly volatilityExitPriceBps?: number | undefined;
  /** Explicit legacy raw-bin override (`VOLATILITY_EXIT_STDDEV`). */
  readonly legacyVolatilityExitStddev?: number | undefined;
}): EntryStrategySpec {
  const athThreshold = args.athBidaskThreshold ?? TA_ATH_BIDASK_PROXIMITY;
  if (
    args.athProximity != null &&
    Number.isFinite(args.athProximity) &&
    args.athProximity >= athThreshold
  ) {
    return "bidask";
  }
  const trendDominates = Math.abs(args.netDriftBins) >= Math.max(3, 2 * args.volatilityStddev);
  if (trendDominates) return "bidask";
  const highVol =
    args.binStep !== undefined
      ? isHighVolatilityForPool({
          stddevBins: args.volatilityStddev,
          binStep: args.binStep,
          volatilityExitPriceBps: args.volatilityExitPriceBps,
          volatilityExitStddev: args.legacyVolatilityExitStddev,
        })
      : isHighVolatility(args.volatilityStddev, args.highVolThreshold ?? 5);
  if (highVol) return "spot";
  if (args.atSupport === true) return "spot";
  return "curve";
}

// ─── Adaptive threshold evolution ────────────────────────────────────────────

/** Signal legs an outcome can train (excludes pnl/timestamp/known-flags). */
type OutcomeSignalKey = keyof Omit<
  OutcomeRecord,
  "pnlUsd" | "outcomeRecordedAt" | "feeIlKnown" | "volumeAuthKnown" | "binUtilKnown"
>;

/** Whether `outcome`'s value for `signalKey` was measured (see OutcomeRecord). */
function outcomeKnownForSignal(outcome: OutcomeRecord, signalKey: OutcomeSignalKey): boolean {
  switch (signalKey) {
    case "feeIlRatio":
      return outcome.feeIlKnown !== false;
    case "volumeAuthenticity":
      return outcome.volumeAuthKnown !== false;
    case "binUtilization":
      return outcome.binUtilKnown !== false;
  }
}

/** Outcomes whose `signalKey` value is measured — the per-signal training set. */
function knownOutcomesForSignal(
  outcomes: ReadonlyArray<OutcomeRecord>,
  signalKey: OutcomeSignalKey,
): Array<OutcomeRecord> {
  return outcomes.filter((o) => outcomeKnownForSignal(o, signalKey));
}

/**
 * Normal-lane open-position cap (AX-I, Bend `lane_cap_allows`): cap 0 (or
 * unset) means unlimited — the global MAX_OPEN_POSITIONS still applies.
 */
export function laneCapAllows(openInLane: number, cap: number): boolean {
  return cap <= 0 || openInLane < cap;
}

export type LaneId = "normal" | "launch" | "fallen-angel" | "hot-window";

/** Lane of a held position from its recorded positionMode (null = normal). */
export function laneIdOfMode(mode: string | null | undefined): LaneId {
  return mode === "launch" || mode === "fallen-angel" || mode === "hot-window" ? mode : "normal";
}

/**
 * Prospective lane for a NEW entry, in branch-dispatch precedence
 * (hot-window owns the pool > fallen-angel > launch/runner > normal).
 * Pure classifier over facts the caller already computed.
 */
export function prospectiveLaneId(input: {
  readonly hotLaneOwnsPool: boolean;
  readonly isFallenAngel: boolean;
  readonly isLaunch: boolean;
}): LaneId {
  if (input.hotLaneOwnsPool) return "hot-window";
  if (input.isFallenAngel) return "fallen-angel";
  if (input.isLaunch) return "launch";
  return "normal";
}

/** Owner contract for `checkVolumeAuthenticity`, a score plus evidence flags. */
interface VolumeAuthResult {
  readonly score: number;
  readonly scoreMilli: number;
  readonly flags: ReadonlyArray<string>;
}

/** Owner contract for a bin-id range. */
export interface BinRange {
  readonly lowerBinId: number;
  readonly upperBinId: number;
}

/** Owner contract for a volatility-adjusted bin range plus its half-width. */
interface VolatilityBinRange {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly halfWidth: number;
}

/** Owner contract for threshold evolution: next thresholds + whether they moved. */
interface ThresholdEvolutionResult {
  readonly thresholds: EvolvableThresholds;
  readonly changed: boolean;
}

/**
 * Absolute evolution bands: evolution may nudge thresholds ±20%/round but
 * must never leave these operating ranges. feeIl's recorded signal caps at
 * MAX_FEE_IL_RATIO=20, so uncapped lift compounds +20%/round unbounded
 * (field incident: growth 1.2 → 13.92, every ENTER blocked). The feeIl band
 * ceiling (3.0) sits above any legitimate floor placement but below runaway;
 * auth/util bands mirror their gate domains ([0.1, 0.9] and [0.05, 0.8]).
 */
export const MIN_FEE_IL_EVOLVED_MIN = 0.3;
export const MIN_FEE_IL_EVOLVED_MAX = 3.0;
export const VOLUME_AUTH_EVOLVED_MIN = 0.1;
export const VOLUME_AUTH_EVOLVED_MAX = 0.9;
export const MIN_BIN_UTIL_EVOLVED_MIN = 0.05;
const MIN_BIN_UTIL_EVOLVED_MAX = 0.8;
/**
 * Evolution write ceiling for volumeAuthThreshold: never push the gate past
 * the default 0.85 ENTER floor into rejecting healthy turnover pools. The
 * read-repair band stays Lean-pinned at 0.9 (`auth_hi = 90`), so this ceiling
 * stays inside the proven bounds.
 */
const VOLUME_AUTH_EVOLUTION_CEILING = 0.85;

/** Clamp an evolved threshold into its absolute band. */
export function clampThreshold(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Bands a threshold set back into its operating ranges on READ.
 *
 * The write path (`evolveThresholds`) clamps, but the persisted row is read
 * back verbatim, so a value written before the bands existed survives every
 * restart. Observed on the live database: `evolved_volume_auth_threshold =
 * 1.0100` and `evolved_min_fee_il_ratio = 5.2078`. A volume-authenticity
 * threshold above the score's 1.0 ceiling is unsatisfiable, so every pool is
 * rejected at the entry pre-filter for the life of the database — the engine
 * scanned pools and entered nothing for weeks while logging only a bare
 * "failed entry pre-filter".
 */
export function clampEvolvedThresholds(thresholds: EvolvableThresholds): EvolvableThresholds {
  return {
    minFeeIlRatio: clampThreshold(
      thresholds.minFeeIlRatio,
      MIN_FEE_IL_EVOLVED_MIN,
      MIN_FEE_IL_EVOLVED_MAX,
    ),
    volumeAuthThreshold: clampThreshold(
      thresholds.volumeAuthThreshold,
      VOLUME_AUTH_EVOLVED_MIN,
      VOLUME_AUTH_EVOLVED_MAX,
    ),
    minBinUtilization: clampThreshold(
      thresholds.minBinUtilization,
      MIN_BIN_UTIL_EVOLVED_MIN,
      MIN_BIN_UTIL_EVOLVED_MAX,
    ),
  };
}

/**
 * Clamp a threshold nudge to ±maxChangePct of the current value.
 * When target > current, nudge upward but never exceed current × (1 + maxChangePct).
 * When target < current, nudge downward but never go below current × (1 - maxChangePct).
 * When target === current, no change.
 */
export function nudgeThreshold(current: number, target: number, maxChangePct: number): number {
  if (current === 0) return target;
  const maxDelta = Math.abs(current) * maxChangePct;
  const rawDelta = target - current;
  const clampedDelta = Math.max(-maxDelta, Math.min(maxDelta, rawDelta));
  return current + clampedDelta;
}

/**
 * Compute PnL-weighted difference between winners (pnlUsd > 0) and losers
 * (pnlUsd < 0) for a given signal key: each trade's signal value is weighted
 * by its |pnlUsd| so a +$0.01 scratch cannot outweigh a $100 win and a -$15
 * blowup outweighs a -$0.10 scratch. Returns 0 when either side has no PnL
 * mass or when the weighted means are equal (no discriminative signal).
 */
export function computeSignalLift(
  outcomes: ReadonlyArray<OutcomeRecord>,
  signalKey: OutcomeSignalKey,
): number {
  // Provenance gate (per-signal): a row whose value for THIS signal was
  // modeled/heuristic/unknown never trains this lift — the same exclusion
  // every live gate applies to the modeled ratio.
  let winWeight = 0;
  let loseWeight = 0;
  let winSignalSum = 0;
  let loseSignalSum = 0;
  for (const o of knownOutcomesForSignal(outcomes, signalKey)) {
    const val = o[signalKey];
    if (!Number.isFinite(val) || !Number.isFinite(o.pnlUsd)) continue;
    if (o.pnlUsd > 0) {
      winWeight += o.pnlUsd;
      winSignalSum += val * o.pnlUsd;
    } else if (o.pnlUsd < 0) {
      const magnitude = -o.pnlUsd;
      loseWeight += magnitude;
      loseSignalSum += val * magnitude;
    }
  }
  if (!(winWeight > 0) || !(loseWeight > 0)) return 0;

  const winMean = winSignalSum / winWeight;
  const loseMean = loseSignalSum / loseWeight;

  // Normalise by the range to keep lift in a comparable scale.
  const range = Math.max(Math.abs(winMean), Math.abs(loseMean), 1e-9);
  return (winMean - loseMean) / range;
}

/**
 * Evolve thresholds based on closed-position outcomes.
 *
 * Returns the (possibly updated) thresholds and whether any changed.
 * Defaults: evolutionInterval=5, maxChangePct=0.20, minOutcomes=5.
 *
 * Absolute bands (field incident 2026-09): the capped-20 feeIl signal lifts
 * the floor +20%/round unbounded — growth ran 1.2 → 13.92 and blocked every
 * ENTER. The bands keep evolution inside sane operating ranges no matter how
 * skewed the recorded signal distribution is; a threshold at its band edge
 * simply stops moving in that direction.
 */
export function evolveThresholds(
  outcomes: ReadonlyArray<OutcomeRecord>,
  current: EvolvableThresholds,
  options?: {
    readonly maxChangePct?: number;
    readonly minOutcomes?: number;
  },
): ThresholdEvolutionResult {
  const minOutcomes = options?.minOutcomes ?? 5;
  if (outcomes.length < minOutcomes) {
    return { thresholds: current, changed: false };
  }

  const maxChangePct = options?.maxChangePct ?? 0.2;

  // Per-signal provenance + sample gates: a leg only moves when at least
  // `minOutcomes` rows carry a MEASURED value for that signal — unknown rows
  // neither train the lift nor count toward the sample. Lift 0 below the
  // gate leaves that threshold unchanged (target = current).
  const liftForSignal = (signalKey: OutcomeSignalKey): number =>
    knownOutcomesForSignal(outcomes, signalKey).length >= minOutcomes
      ? computeSignalLift(outcomes, signalKey)
      : 0;
  const feeLift = liftForSignal("feeIlRatio");
  const authLift = liftForSignal("volumeAuthenticity");
  const utilLift = liftForSignal("binUtilization");

  // Positive lift means higher signal values correlate with wins → raise the
  // threshold to prefer stronger signals. Negative lift means the opposite.
  // Target nudges the current value toward a direction proportional to lift.
  const feeTarget = current.minFeeIlRatio * (1 + feeLift);
  const authTarget = current.volumeAuthThreshold * (1 + authLift);
  const utilTarget = current.minBinUtilization * (1 + utilLift);

  const newFeeIl = clampThreshold(
    nudgeThreshold(current.minFeeIlRatio, feeTarget, maxChangePct),
    MIN_FEE_IL_EVOLVED_MIN,
    MIN_FEE_IL_EVOLVED_MAX,
  );
  const newAuth = clampThreshold(
    nudgeThreshold(current.volumeAuthThreshold, authTarget, maxChangePct),
    VOLUME_AUTH_EVOLVED_MIN,
    VOLUME_AUTH_EVOLUTION_CEILING,
  );
  const newUtil = clampThreshold(
    nudgeThreshold(current.minBinUtilization, utilTarget, maxChangePct),
    MIN_BIN_UTIL_EVOLVED_MIN,
    MIN_BIN_UTIL_EVOLVED_MAX,
  );

  const changed =
    newFeeIl !== current.minFeeIlRatio ||
    newAuth !== current.volumeAuthThreshold ||
    newUtil !== current.minBinUtilization;

  return {
    thresholds: {
      minFeeIlRatio: newFeeIl,
      volumeAuthThreshold: newAuth,
      minBinUtilization: newUtil,
    },
    changed,
  };
}

/** Lane ids in branch-dispatch precedence order (shared by the engine and the reload refresh). */
export const LANE_IDS: ReadonlyArray<LaneId> = ["normal", "launch", "fallen-angel", "hot-window"];

/** Threshold state split into the global value and its per-lane copies. */
interface LaneThresholdState {
  readonly global: EvolvableThresholds;
  readonly lanes: Readonly<Record<LaneId, EvolvableThresholds>>;
}

/** Which thresholds were loaded from the DB or moved by an evolution pass. */
interface ThresholdEvolutionOwnership {
  readonly globalEvolved: boolean;
  readonly evolvedLanes: ReadonlySet<LaneId>;
}

/**
 * Rebase config-backed thresholds after an accepted hot reload (SIGHUP).
 *
 * The engine copies config thresholds into `evolvedThresholds`/`laneThresholds`
 * at startup, and a reload swaps the `AppConfig` object in place — so without
 * this the screener sees the new `VOLUME_AUTH_THRESHOLD`/`MIN_BIN_UTILIZATION`
 * while `gatePoolQuality` keeps gating on the boot values. Values with
 * evolution provenance (persisted rows or an evolution pass, tracked by
 * `ownership`) keep their independently evolved value; everything else takes
 * the reloaded config.
 */
export function refreshConfigBackedThresholds(
  state: LaneThresholdState,
  ownership: ThresholdEvolutionOwnership,
  nextConfig: EvolvableThresholds,
): LaneThresholdState {
  const lanes: Record<LaneId, EvolvableThresholds> = { ...state.lanes };
  for (const lane of LANE_IDS) {
    if (!ownership.evolvedLanes.has(lane)) lanes[lane] = nextConfig;
  }
  return { global: ownership.globalEvolved ? state.global : nextConfig, lanes };
}

/** One threshold field whose persisted/evolved value differs from config. */
interface ThresholdFieldOverride {
  readonly field: keyof EvolvableThresholds;
  readonly configured: number;
  readonly effective: number;
}

/** Effective threshold values that override the configured floor in one scope. */
export interface ThresholdOverride {
  readonly scope: "global" | LaneId;
  readonly fields: ReadonlyArray<ThresholdFieldOverride>;
}

const THRESHOLD_ENV_KEYS: Readonly<Record<keyof EvolvableThresholds, string>> = {
  minFeeIlRatio: "MIN_FEE_IL_RATIO",
  volumeAuthThreshold: "VOLUME_AUTH_THRESHOLD",
  minBinUtilization: "MIN_BIN_UTILIZATION",
};

/** Operator warning for persisted thresholds that override configured gates. */
type ThresholdOverrideWarning = {
  readonly message: string;
  readonly data: {
    readonly configured: EvolvableThresholds;
    readonly overrides: ReadonlyArray<{
      readonly scope: "global" | LaneId;
      readonly fields: ReadonlyArray<{
        readonly field: keyof EvolvableThresholds;
        readonly envKey: string;
        readonly configured: number;
        readonly effective: number;
      }>;
    }>;
  };
};

/**
 * Format the startup warning when persisted evolved thresholds override any
 * configured gate value (so operators see why `MIN_FEE_IL_RATIO` etc. is
 * shadowed and can clear the rows with `prism config reset-thresholds`).
 * Returns null when no scope overrides config.
 */
export function thresholdOverrideWarning(
  configured: EvolvableThresholds,
  overrides: ReadonlyArray<ThresholdOverride>,
): ThresholdOverrideWarning | null {
  if (overrides.length === 0) return null;
  const envKeys = [
    ...new Set(
      overrides.flatMap((override) =>
        override.fields.map((field) => THRESHOLD_ENV_KEYS[field.field]),
      ),
    ),
  ];
  return {
    message: `[threshold-evolution] Persisted evolved thresholds override configured values (${envKeys.join(", ")}) — run \`prism config reset-thresholds\` then restart to re-seed from config.toml/env`,
    data: {
      configured,
      overrides: overrides.map((override) => ({
        scope: override.scope,
        fields: override.fields.map((field) => ({
          field: field.field,
          envKey: THRESHOLD_ENV_KEYS[field.field],
          configured: field.configured,
          effective: field.effective,
        })),
      })),
    },
  };
}

export interface ThresholdHydration {
  readonly global: EvolvableThresholds;
  readonly lanes: Readonly<Record<LaneId, EvolvableThresholds>>;
  readonly globalEvolved: boolean;
  readonly evolvedLanes: ReadonlySet<LaneId>;
  /** True when the persisted global row was outside its absolute band and was clamped. */
  readonly globalRepaired: boolean;
  /** Every scope whose effective thresholds differ from the configured values. */
  readonly overrides: ReadonlyArray<ThresholdOverride>;
}

const EVOLVABLE_THRESHOLD_FIELDS: ReadonlyArray<keyof EvolvableThresholds> = [
  "minFeeIlRatio",
  "volumeAuthThreshold",
  "minBinUtilization",
];

function thresholdFieldOverrides(
  configured: EvolvableThresholds,
  effective: EvolvableThresholds,
): ReadonlyArray<ThresholdFieldOverride> {
  const fields: ThresholdFieldOverride[] = [];
  for (const field of EVOLVABLE_THRESHOLD_FIELDS) {
    if (effective[field] !== configured[field]) {
      fields.push({ field, configured: configured[field], effective: effective[field] });
    }
  }
  return fields;
}

function thresholdsEqual(a: EvolvableThresholds, b: EvolvableThresholds): boolean {
  return (
    a.minFeeIlRatio === b.minFeeIlRatio &&
    a.volumeAuthThreshold === b.volumeAuthThreshold &&
    a.minBinUtilization === b.minBinUtilization
  );
}

/**
 * Report every scope whose effective thresholds differ from the configured
 * floor. Startup uses this to surface silent persisted-evolution overrides
 * (live incident: `evolved_thresholds:normal.minFeeIlRatio = 3.0` and
 * `evolved_min_fee_il_ratio = 2.7372` shadowed `MIN_FEE_IL_RATIO=1.2`).
 */
function collectThresholdOverrides(input: {
  readonly configured: EvolvableThresholds;
  readonly global: EvolvableThresholds;
  readonly lanes: Readonly<Record<LaneId, EvolvableThresholds>>;
}): ReadonlyArray<ThresholdOverride> {
  const overrides: ThresholdOverride[] = [];
  const globalFields = thresholdFieldOverrides(input.configured, input.global);
  if (globalFields.length > 0) overrides.push({ scope: "global", fields: globalFields });
  for (const lane of LANE_IDS) {
    const fields = thresholdFieldOverrides(input.configured, input.lanes[lane]);
    if (fields.length > 0) overrides.push({ scope: lane, fields });
  }
  return overrides;
}

/**
 * Resolve startup threshold state from configured values plus persisted
 * evolution rows.
 *
 * Clearing the persisted keys (`prism config reset-thresholds`) makes both
 * `persistedGlobal` and `persistedLanes` empty, so this seeds the global and
 * every lane directly from config with no evolved provenance and no override
 * warning — startup never resurrects stale values. Persisted global rows are
 * clamped into the Lean-pinned absolute bands (`clampEvolvedThresholds`);
 * `globalRepaired` tells the caller to write the clamped repair back.
 */
export function hydrateThresholds(input: {
  readonly configured: EvolvableThresholds;
  readonly persistedGlobal: EvolvableThresholds | null;
  readonly persistedLanes: Readonly<Partial<Record<LaneId, EvolvableThresholds | null>>>;
}): ThresholdHydration {
  const global =
    input.persistedGlobal === null
      ? input.configured
      : clampEvolvedThresholds(input.persistedGlobal);
  const globalRepaired =
    input.persistedGlobal !== null && !thresholdsEqual(global, input.persistedGlobal);
  const lanes: Record<LaneId, EvolvableThresholds> = {
    normal: global,
    launch: global,
    "fallen-angel": global,
    "hot-window": global,
  };
  const evolvedLanes = new Set<LaneId>(input.persistedGlobal !== null ? LANE_IDS : []);
  for (const lane of LANE_IDS) {
    const persisted = input.persistedLanes[lane];
    if (persisted === undefined || persisted === null) continue;
    lanes[lane] = clampEvolvedThresholds(persisted);
    evolvedLanes.add(lane);
  }
  return {
    global,
    lanes,
    globalEvolved: input.persistedGlobal !== null,
    evolvedLanes,
    globalRepaired,
    overrides: collectThresholdOverrides({ configured: input.configured, global, lanes }),
  };
}

// ─── F4: OOR recovery prediction ──────────────────────────────────────────────

/**
 * Estimate the probability that an OOR position recovers into its existing
 * range. Heuristic: typical mean-reversion amplitude (mean |Δbin| over the
 * recent history) divided by current drift distance. If the typical swing is
 * at least as large as the current drift, the price is more likely to come
 * back. Trending or runaway series score low; oscillating series score high.
 * Returns 0.5 for empty history (no signal, fall through to defaults).
 */
export function estimateRecoveryProbability(
  recentBins: ReadonlyArray<number>,
  currentDriftBins: number,
): number {
  if (recentBins.length < 2) return 0.5;

  let sumAbsDelta = 0;
  for (let i = 1; i < recentBins.length; i++) {
    sumAbsDelta += Math.abs((recentBins[i] ?? 0) - (recentBins[i - 1] ?? 0));
  }
  const meanAbsDelta = sumAbsDelta / (recentBins.length - 1);

  if (meanAbsDelta <= 0) {
    return currentDriftBins <= 0 ? 1 : 0;
  }

  const ratio = meanAbsDelta / (meanAbsDelta + currentDriftBins);
  return Math.max(0, Math.min(1, ratio));
}

/**
 * Decide whether to HOLD the position in expectation of recovery rather than
 * REBALANCE. Returns true when the recovery probability is at/above the hold
 * threshold (we believe the price will come back). Returns false otherwise
 * (including in the gray zone — we rebalance rather than gamble).
 */
export function shouldHoldForRecovery(recoveryProbability: number, holdThreshold: number): boolean {
  return recoveryProbability >= holdThreshold;
}

// ─── Darwinian signal weighting ─────────────────────────────────────────────

interface ResolvedSignalWeightOptions {
  readonly windowDays: number;
  readonly minOutcomes: number;
  readonly boostFactor: number;
  readonly decayFactor: number;
  readonly weightFloor: number;
  readonly weightCeiling: number;
}

function resolveSignalWeightOptions(
  options:
    | {
        readonly windowDays?: number;
        readonly minOutcomes?: number;
        readonly boostFactor?: number;
        readonly decayFactor?: number;
        readonly weightFloor?: number;
        readonly weightCeiling?: number;
      }
    | undefined,
): ResolvedSignalWeightOptions {
  if (options === undefined) {
    return {
      windowDays: 60,
      minOutcomes: 10,
      boostFactor: 1.05,
      decayFactor: 0.95,
      weightFloor: 0.3,
      weightCeiling: 2.5,
    };
  }
  return {
    windowDays: options.windowDays ?? 60,
    minOutcomes: options.minOutcomes ?? 10,
    boostFactor: options.boostFactor ?? 1.05,
    decayFactor: options.decayFactor ?? 0.95,
    weightFloor: options.weightFloor ?? 0.3,
    weightCeiling: options.weightCeiling ?? 2.5,
  };
}

function recentOutcomesInWindow(
  outcomes: ReadonlyArray<OutcomeRecord>,
  cutoff: number,
): Array<OutcomeRecord> {
  return outcomes.filter((o) => o.outcomeRecordedAt > cutoff);
}

interface QuartileExpectancy {
  readonly highMeanPnlUsd: number;
  readonly lowMeanPnlUsd: number;
}

/**
 * Signed PnL expectancy by signal quartile: mean pnlUsd of the top-signal
 * quartile vs the bottom-signal quartile. Empty/too-small sets return null.
 */
function quartileExpectancy(
  outcomes: ReadonlyArray<OutcomeRecord>,
  signalKey: OutcomeSignalKey,
): QuartileExpectancy | null {
  const known = knownOutcomesForSignal(outcomes, signalKey)
    .filter((o) => Number.isFinite(o[signalKey]) && Number.isFinite(o.pnlUsd))
    // Break signal ties deterministically by PnL so reordering identical
    // (signal, pnl) rows can never change group membership or float sums.
    .sort((a, b) => a[signalKey] - b[signalKey] || a.pnlUsd - b.pnlUsd);
  if (known.length < 2) return null;
  const minSignal = known[0]![signalKey];
  const maxSignal = known[known.length - 1]![signalKey];
  // Zero spread: every outcome carries the same signal value, so there is no
  // signal to rank on. Skip the nudge instead of slicing tied rows arbitrarily.
  if (minSignal === maxSignal) return null;
  const groupSize = Math.max(1, Math.floor(known.length / 4));
  const lowBoundary = known[groupSize - 1]![signalKey];
  const highBoundary = known[known.length - groupSize]![signalKey];
  let lowRows: ReadonlyArray<OutcomeRecord>;
  let highRows: ReadonlyArray<OutcomeRecord>;
  if (lowBoundary < highBoundary) {
    // Value-based groups: boundary ties join their own side as a whole, so
    // membership depends only on signal values, never row order.
    lowRows = known.filter((o) => o[signalKey] <= lowBoundary);
    highRows = known.filter((o) => o[signalKey] >= highBoundary);
  } else {
    // Quartile cutoffs collide inside a tied block (lowBoundary ===
    // highBoundary): split strictly above/below the median and skip when no
    // clean separation exists.
    const median = known[Math.floor(known.length / 2)]![signalKey];
    lowRows = known.filter((o) => o[signalKey] < median);
    highRows = known.filter((o) => o[signalKey] > median);
    if (lowRows.length === 0 || highRows.length === 0) return null;
  }
  const meanPnl = (rows: ReadonlyArray<OutcomeRecord>): number =>
    rows.reduce((sum, row) => sum + row.pnlUsd, 0) / rows.length;
  return {
    highMeanPnlUsd: meanPnl(highRows),
    lowMeanPnlUsd: meanPnl(lowRows),
  };
}

/**
 * Weight nudge from signed quartile PnL expectancy: boost ONLY when the
 * high-signal quartile has positive mean PnL AND beats the low-signal
 * quartile. A losing top-quartile print can never boost a signal; equal
 * positive expectancy is neutral, and underperformance/losses decay it.
 */
function signalWeightNudge(
  expectancy: QuartileExpectancy,
  boostFactor: number,
  decayFactor: number,
): number {
  const { highMeanPnlUsd: high, lowMeanPnlUsd: low } = expectancy;
  if (high > 0 && high > low) return boostFactor;
  if (high < low || high <= 0) return decayFactor;
  return 1;
}

const WEIGHTED_SIGNALS: ReadonlyArray<OutcomeSignalKey> = [
  "feeIlRatio",
  "volumeAuthenticity",
  "binUtilization",
];

function applySignalWeightNudges(
  current: SignalWeights,
  recent: ReadonlyArray<OutcomeRecord>,
  boostFactor: number,
  decayFactor: number,
  weightFloor: number,
  weightCeiling: number,
  minOutcomes: number,
): SignalWeights {
  let updated = { ...current, updatedAt: Date.now() };
  for (const signal of WEIGHTED_SIGNALS) {
    // Per-signal provenance + sample gate: below `minOutcomes` measured rows
    // for this signal its weight stays put (other legs still evolve).
    if (knownOutcomesForSignal(recent, signal).length < minOutcomes) continue;
    const expectancy = quartileExpectancy(recent, signal);
    if (expectancy === null) continue;
    const nudge = signalWeightNudge(expectancy, boostFactor, decayFactor);
    const newWeight = clampWeight(updated[signal] * nudge, weightFloor, weightCeiling);
    updated = { ...updated, [signal]: newWeight };
  }
  return updated;
}

export function computeSignalWeights(
  outcomes: ReadonlyArray<OutcomeRecord>,
  current: SignalWeights,
  options?: {
    readonly windowDays?: number;
    readonly minOutcomes?: number;
    readonly boostFactor?: number;
    readonly decayFactor?: number;
    readonly weightFloor?: number;
    readonly weightCeiling?: number;
  },
): SignalWeights {
  const resolved = resolveSignalWeightOptions(options);
  const cutoff = Date.now() - resolved.windowDays * 24 * 60 * 60 * 1000;
  const recent = recentOutcomesInWindow(outcomes, cutoff);
  if (recent.length < resolved.minOutcomes) {
    return current;
  }
  return applySignalWeightNudges(
    current,
    recent,
    resolved.boostFactor,
    resolved.decayFactor,
    resolved.weightFloor,
    resolved.weightCeiling,
    resolved.minOutcomes,
  );
}

function clampWeight(value: number, floor: number, ceiling: number): number {
  return Math.max(floor, Math.min(ceiling, value));
}

/**
 * Farm-APR score normalization: a farm streaming FARM_APR_SCORE_REFERENCE_PCT
 * (annualized) or more earns the full FARM_SCORE_WEIGHT contribution; smaller
 * APRs scale linearly. The contribution is a fixed, bounded tie-breaker — it
 * is deliberately NOT part of the Darwinian SignalWeights so weight evolution
 * cannot inflate farm yield above fee/IL quality signals.
 */
export const FARM_APR_SCORE_REFERENCE_PCT = 100;
export const FARM_SCORE_WEIGHT = 1;

/**
 * Momentum defaults (mirror the config-service validators so the pure score
 * and the program call sites agree without the config layer).
 */
export const DEFAULT_MOMENTUM_REFERENCE_BINS = 20;
export const DEFAULT_MOMENTUM_SCORE_WEIGHT = 0.15;
export const DEFAULT_MOMENTUM_CONF_BOOST = 0.05;
export const DEFAULT_MAX_NEGATIVE_DRIFT_BINS = -8;

/**
 * Bounded momentum boost: clamp01(max(netDriftBins, 0) / referenceBins) *
 * weight. Negative drift contributes 0 (no credit for falling prices); drift
 * at or above the reference saturates at the full weight. Used by the
 * weightedEntryScore momentum term (weight = entryMomentumScoreWeight) and
 * the normal-ENTER confidence boost (weight = entryMomentumConfBoost).
 */
export function entryMomentumBoost(
  netDriftBins: number,
  referenceBins: number,
  weight: number,
): number {
  if (!Number.isFinite(netDriftBins) || referenceBins <= 0) return 0;
  const fraction = Math.min(Math.max(netDriftBins, 0) / referenceBins, 1);
  return fraction * weight;
}

/**
 * [drift-gate] predicate: a NORMAL/market-lane ENTER is rejected when the
 * pool's net active-bin drift sits below the configured floor (strict <, so
 * an exactly-at-floor pool still enters). Runner and launch-lane pools are
 * exempt at the call site — the dip-ladder fills ON dips and young launch
 * pools have no bin history to drift.
 */
export function driftGateRejected(netDriftBins: number, maxNegativeDriftBins: number): boolean {
  return netDriftBins < maxNegativeDriftBins;
}

/**
 * Normal/market-lane ENTER confidence: the static fee/IL base confidence
 * (min(0.5 + feeIlRatio * 0.05, 0.85)) plus a bounded momentum boost for
 * positive drift (negative → 0), still capped at 0.85. Runner/launch lanes
 * keep the static formula inline and are NOT covered here.
 */
export function normalEntryConfidence(
  feeIlRatio: number,
  netDriftBins: number,
  opts?: { readonly referenceBins: number; readonly confBoost: number },
): number {
  const boost = entryMomentumBoost(
    netDriftBins,
    opts?.referenceBins ?? DEFAULT_MOMENTUM_REFERENCE_BINS,
    opts?.confBoost ?? DEFAULT_MOMENTUM_CONF_BOOST,
  );
  return Math.min(0.5 + feeIlRatio * 0.05 + boost, 0.85);
}

/**
 * Provenance-aware ENTER confidence (the redeploy doctrine, now every lane):
 * the modeled fee/IL ratio gets NO vote
 * when fees are unmeasured — it previously voted through the confidence
 * back door on the normal/launch lanes (a gecko pool's binStep-modeled
 * ratio could push confidence across the 0.65 risk line in EITHER
 * direction, while every other consumer excludes it). Measured fees use
 * the static formula unchanged (Lean-proved kernel); unmeasured pools
 * derive confidence from the signals that ARE known (measured volume
 * authenticity + on-chain bin utilization) plus the same momentum boost.
 */
export function entryConfidenceForMetrics(
  metrics: PoolMetrics,
  opts?: { readonly referenceBins?: number; readonly confBoost?: number },
): number {
  const driftBins = metrics.netDriftBins ?? 0;
  if (hasMeasuredFees(metrics)) {
    return normalEntryConfidence(metrics.feeIlRatio, driftBins, {
      referenceBins: opts?.referenceBins ?? DEFAULT_MOMENTUM_REFERENCE_BINS,
      confBoost: opts?.confBoost ?? DEFAULT_MOMENTUM_CONF_BOOST,
    });
  }
  return confidenceFromKnownSignals(metrics, driftBins, opts);
}

/** Unmeasured-fee confidence from the KNOWN signals only (same shape as the
 *  redeploy candidate's unknown branch, plus momentum). */
function confidenceFromKnownSignals(
  metrics: PoolMetrics,
  driftBins: number,
  opts?: { readonly referenceBins?: number; readonly confBoost?: number },
): number {
  let confidence = 0.5;
  if (hasMeasuredVolume(metrics)) {
    confidence += 0.1 + Math.max(0, metrics.volumeAuthenticity - 0.8) * 0.25;
  }
  if (metrics.binUtilizationKnown) {
    confidence += 0.05 + metrics.binUtilization * 0.1;
  }
  confidence += entryMomentumBoost(
    driftBins,
    opts?.referenceBins ?? DEFAULT_MOMENTUM_REFERENCE_BINS,
    opts?.confBoost ?? DEFAULT_MOMENTUM_CONF_BOOST,
  );
  return Math.min(Math.max(confidence, 0), 0.85);
}

/**
 * Hard ENTER candidate floors — the single source for the live, replay and
 * redeploy candidate verdicts (Lean twin: `candidate_gates` in
 * Kernels.lean). The multiplier/minimum legs are deliberately distinct from
 * the softer pre-filter thresholds (`MIN_FEE_IL_RATIO`, `MIN_BIN_UTILIZATION`):
 * a pool may pass the pre-filter yet still fail candidacy here.
 *
 * The volume-authenticity leg is NOT a constant: its floor is the caller's
 * `ENTRY_VOLUME_AUTH_MIN` (config, default 0.85, clamped up to
 * `VOLUME_AUTH_THRESHOLD` once all config layers resolve). It used to be a module constant, which
 * silently made `VOLUME_AUTH_THRESHOLD` inert below 0.8 — an operator lowering
 * the visible knob changed nothing and no audit row said why. The comparison is
 * INCLUSIVE (`>=`): the score is discrete (1.0, 0.85, 0.80, 0.70, 0.65, …), so a
 * strict `>` made the floor's own value unaddressable (0.70 could not admit a
 * 0.70 print). The other legs stay strict; their floors are multipliers, not
 * operator-set thresholds.
 */
const CANDIDATE_FEE_IL_MULTIPLIER = 1.5;
const CANDIDATE_BIN_UTILIZATION_MIN = 0.4;
const CANDIDATE_TVL_MULTIPLIER = 2;

function candidateBinUtilizationPasses(
  binUtilActive: number | undefined,
  binUtilTotal: number | undefined,
  binUtilization: number,
): boolean {
  if (binUtilActive !== undefined && binUtilTotal !== undefined) {
    return binUtilizationAboveBps(
      binUtilActive,
      binUtilTotal,
      binUtilizationThresholdBps(CANDIDATE_BIN_UTILIZATION_MIN),
    );
  }
  return binUtilization > CANDIDATE_BIN_UTILIZATION_MIN;
}

export type CandidateGateLeg = "feeIlRatio" | "volumeAuthenticity" | "binUtilization" | "tvlUsd";

export interface CandidateGateFailure {
  readonly leg: CandidateGateLeg;
  /** Observed value this cycle (the unmeasured model's print when unknown). */
  readonly actual: number;
  /**
   * Floor the actual must meet: strict (`actual > required`) for the
   * multiplier legs, inclusive (`actual >= required`) for the operator-set
   * volume-authenticity floor.
   */
  readonly required: number;
}

export interface CandidateGateVerdict {
  readonly passed: boolean;
  readonly failures: ReadonlyArray<CandidateGateFailure>;
}

function candidateTvlFailure(
  tvlUsd: number,
  tvlUsdMicro: number | undefined,
  minPoolTvlUsd: number,
  minTvlUsd: number | undefined,
): CandidateGateFailure | null {
  const required = minTvlUsd ?? minPoolTvlUsd * CANDIDATE_TVL_MULTIPLIER;
  const passes =
    minTvlUsd === undefined
      ? usdAboveScaledThreshold(tvlUsd, tvlUsdMicro, minPoolTvlUsd, CANDIDATE_TVL_MULTIPLIER)
      : usdAboveScaledThreshold(tvlUsd, tvlUsdMicro, minTvlUsd, 1);
  return passes ? null : { leg: "tvlUsd", actual: tvlUsd, required };
}

/**
 * Measured-only ENTER candidate verdict (modeled fee/IL never votes): the
 * fee/IL leg is conditional on measured provenance (an unknown ratio is
 * neither trusted nor penalized), while volume authenticity and bin
 * utilization FAIL CLOSED on unknown provenance — a fabricated print
 * cannot qualify a pool. `passed` is exactly `failures.length === 0`, and
 * every failing leg is reported with its concrete actual/required values
 * so the `[candidate-gate]` audit row can name why candidacy failed.
 * For volumeAuthenticity, a failure whose actual is AT OR ABOVE `required` can
 * only be an unknown-provenance leg (the floor is inclusive); for the strict
 * binUtilization leg the same holds only above `required`.
 *
 * `minVolumeAuth` is the operator's ENTER floor (config `ENTRY_VOLUME_AUTH_MIN`,
 * default 0.85), so the audit row reports the value the run was configured with
 * rather than a module constant nobody can see.
 *
 * `minTvlUsd` is an optional absolute lane TVL floor (strict `tvlUsd >
 * minTvlUsd`): launch/runner candidates admitted under `LAUNCH_SCAN_MIN_TVL_USD`
 * pass their lane floor instead of the normal-lane `2 × minPoolTvlUsd`
 * candidate floor. Omitted → the normal-lane `2 × minPoolTvlUsd` floor.
 */
export function evaluateCandidateGates(
  feeIlRatioKnown: boolean,
  feeIlRatio: number,
  minFeeIlRatio: number,
  volumeAuthKnown: boolean,
  volumeAuth: number,
  minVolumeAuth: number,
  binUtilKnown: boolean,
  binUtilization: number,
  tvlUsd: number,
  minPoolTvlUsd: number,
  volumeAuthMilli?: number,
  binUtilActive?: number,
  binUtilTotal?: number,
  tvlUsdMicro?: number,
  minTvlUsd?: number,
): CandidateGateVerdict {
  const failures: Array<CandidateGateFailure> = [];
  if (feeIlRatioKnown && !(feeIlRatio > minFeeIlRatio * CANDIDATE_FEE_IL_MULTIPLIER)) {
    failures.push({
      leg: "feeIlRatio",
      actual: feeIlRatio,
      required: minFeeIlRatio * CANDIDATE_FEE_IL_MULTIPLIER,
    });
  }
  const volumeAuthPasses =
    volumeAuthMilli !== undefined
      ? volumeAuthMeetsFloor(volumeAuthMilli, volumeAuthFloorMilli(minVolumeAuth))
      : volumeAuth >= minVolumeAuth;
  if (!volumeAuthKnown || !volumeAuthPasses) {
    failures.push({
      leg: "volumeAuthenticity",
      actual: volumeAuth,
      required: minVolumeAuth,
    });
  }
  const binUtilPasses = candidateBinUtilizationPasses(binUtilActive, binUtilTotal, binUtilization);
  if (!binUtilKnown || !binUtilPasses) {
    failures.push({
      leg: "binUtilization",
      actual: binUtilization,
      required: CANDIDATE_BIN_UTILIZATION_MIN,
    });
  }
  const tvlFailure = candidateTvlFailure(tvlUsd, tvlUsdMicro, minPoolTvlUsd, minTvlUsd);
  if (tvlFailure !== null) failures.push(tvlFailure);
  return { passed: failures.length === 0, failures };
}

/** Audit-ready rendering of candidate-gate failures: strict legs render
 *  `actual <= required`, the inclusive volume floor renders `actual < required`,
 *  and an unmeasured-provenance failure names the operator's comparison. */
export function formatCandidateGateFailures(failures: ReadonlyArray<CandidateGateFailure>): string {
  return failures
    .map((failure) => {
      if (failure.leg === "tvlUsd") {
        return `tvlUsd ${failure.actual.toFixed(0)} <= ${failure.required.toFixed(0)} required`;
      }
      const actual = failure.actual.toFixed(2);
      const required = failure.required.toFixed(2);
      if (failure.leg === "volumeAuthenticity") {
        // Inclusive floor: a print AT the floor is a passing measured value,
        // so a failure there can only be unknown provenance.
        if (failure.actual >= failure.required) {
          return `volumeAuthenticity unmeasured (${actual}, required >= ${required} measured)`;
        }
        return `volumeAuthenticity ${actual} < ${required} required`;
      }
      // Strict leg: a failed print already above the floor was rejected on
      // provenance (unknown bin source), not on the number itself.
      if (failure.leg === "binUtilization" && failure.actual > failure.required) {
        return `${failure.leg} unmeasured (${actual}, required > ${required} measured)`;
      }
      return `${failure.leg} ${actual} <= ${required} required`;
    })
    .join("; ");
}

/** REBALANCE/HOLD-lane confidence: measured fees take the lane formula;
 *  a modeled ratio contributes NOTHING (base only — the modeled number
 *  gets no vote in either direction, and the base alone is what the
 *  structural gates adjudicate). */
export function laneConfidenceFromMetrics(
  metrics: PoolMetrics,
  base: number,
  slope: number,
  cap: number,
): number {
  return hasMeasuredFees(metrics) ? Math.min(base + metrics.feeIlRatio * slope, cap) : base;
}

/** Fee/IL score term. EXCLUDED (0, not trusted in either direction) when the
 * ratio is modeled/fabricated (feeIlRatioKnown=false): GeckoTerminal's
 * pool_fee_percentage is null for every CL pool, so gecko fees are a generic
 * `0.0025 + binStep/1e4` base-rate MODEL — and the Data API exposes per-pool
 * baseFeePct, so the generic model can OVERSTATE a pool's real base fee.
 * Mirrors the [fee-il-gate] floor and the ×1.5 candidate requirement, which
 * likewise skip the modeled ratio (program.ts). */
function feeScoreTerm(metrics: PoolMetrics, weights: SignalWeights): number {
  if (!hasMeasuredFees(metrics)) return 0;
  return Math.min(metrics.feeIlRatio, MAX_FEE_IL_RATIO) * weights.feeIlRatio;
}

/** Volume-authenticity term. Unknown metrics contribute 0 (fail-closed) rather
 * than a fabricated 1.0. */
function authenticityScoreTerm(metrics: PoolMetrics, weights: SignalWeights): number {
  if (!hasMeasuredVolume(metrics)) return 0;
  return metrics.volumeAuthenticity * weights.volumeAuthenticity;
}

/** Bin-utilization term. Unknown metrics contribute 0 (fail-closed). */
function binUtilizationScoreTerm(metrics: PoolMetrics, weights: SignalWeights): number {
  if (!metrics.binUtilizationKnown) return 0;
  return metrics.binUtilization * weights.binUtilization;
}

/** Farm-APR tie-breaker term (fixed constant outside SignalWeights, so weight
 * evolution cannot inflate farm yield above fee/IL quality signals). */
function farmScoreTerm(metrics: PoolMetrics): number {
  return (
    Math.min(Math.max(metrics.farmAprPct ?? 0, 0) / FARM_APR_SCORE_REFERENCE_PCT, 1) *
    FARM_SCORE_WEIGHT
  );
}

/** Momentum term: bounded credit for price rising across the recent-bin
 * window (netDriftBins), saturating at the full weight once drift reaches the
 * reference. Negative drift contributes 0 — falling prices get no credit. */
function momentumScoreTerm(
  metrics: PoolMetrics,
  momentum: { readonly referenceBins: number; readonly scoreWeight: number } | undefined,
): number {
  return entryMomentumBoost(
    metrics.netDriftBins ?? 0,
    momentum?.referenceBins ?? DEFAULT_MOMENTUM_REFERENCE_BINS,
    momentum?.scoreWeight ?? DEFAULT_MOMENTUM_SCORE_WEIGHT,
  );
}

export function weightedEntryScore(
  metrics: PoolMetrics,
  weights: SignalWeights,
  momentum?: { readonly referenceBins: number; readonly scoreWeight: number },
): number {
  // Plain weighted SUM (no normalization by total applied weight), so an
  // excluded term simply drops its contribution and the remaining signals
  // keep their absolute scale.
  const tvlContrib = Math.min(metrics.pool.tvlUsd / 1_000_000, 1) * weights.tvlUsd;
  const velContrib = (1 / (1 + Math.abs(metrics.tvlVelocity))) * weights.tvlVelocity * 0.1;

  return (
    feeScoreTerm(metrics, weights) +
    authenticityScoreTerm(metrics, weights) +
    binUtilizationScoreTerm(metrics, weights) +
    tvlContrib +
    velContrib +
    farmScoreTerm(metrics) +
    momentumScoreTerm(metrics, momentum)
  );
}
