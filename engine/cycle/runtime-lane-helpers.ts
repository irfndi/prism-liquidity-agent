/**
 * Read-only lane-threshold, signal-weight, time-in-range and day/baseline
 * helpers over narrow views (#889). Each helper is a module function over the
 * narrow runtime slice it reads, so `LiveProgramRuntime` carries state and
 * wiring instead of derived accessors. Behaviour is identical to the former
 * runtime closures.
 */
import {
  type DailyBaselineSeedContributions,
  applyEmptyReapBaselineCorrection,
} from "../autonomous-runtime.js";
import type { AppConfig } from "../config-service.js";
import type { PositionRecord } from "../db-service.js";
import { parseJsonMetadata } from "../paper-ledger.js";
import {
  DEFAULT_COLD_START_IN_RANGE_PCT,
  DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS,
  type PositionRangeStats,
  estimateEmpiricalTimeInRange,
} from "../range-stats.js";
import { usdToSol } from "../sol-equity.js";
import { resolvePositionRealizedTimeInRangePrimary } from "../blood-range-stats-kernels.js";
import {
  type EvolvableThresholds,
  type LaneId,
  clampEvolvedThresholds,
  laneIdOfMode,
  prospectiveLaneId,
} from "../strategy-service.js";
import type { SignalWeights } from "../types.js";
import type { LaneThresholdsRecord, SignalWeightsRecord } from "./live-program-model.js";

/** The read view is the config-bearing runtime (structural, so `LiveProgramRuntime` satisfies it). */
interface ConfigView {
  readonly config: AppConfig;
}

/** State the realized time-in-range probe reads. */
interface TimeInRangeView extends ConfigView {
  readonly positionRangeStatsCache: ReadonlyMap<string, PositionRangeStats>;
}

/** State the prospective-lane classifier reads. */
interface ProspectiveLaneView {
  readonly fallenAngelCandidatePools: ReadonlySet<string>;
  readonly launchScanPools: ReadonlySet<string>;
}

/** State the position-known threshold lookup reads. */
interface LaneThresholdsView {
  readonly laneThresholds: Record<LaneId, EvolvableThresholds>;
}

/** State the daily seed-contribution builder reads. */
interface DailySeedView {
  readonly trackedPositions: ReadonlyMap<string, PositionRecord>;
}

/** State the SOL empty-reap baseline twin reads. */
interface BaselineSolView {
  readonly dailyBaselineDay: string;
  readonly dailyBaselineEquityUsd: number;
  readonly dailyBaselineEquitySol: number | null;
  readonly dailyBaselineSolPriceUsd: number | null;
}

function coldStartInRangePrior(rt: ConfigView): number {
  const configured = rt.config.expectedProfitColdStartInRangePct;
  return configured !== undefined && Number.isFinite(configured)
    ? configured
    : DEFAULT_COLD_START_IN_RANGE_PCT;
}

export function resolveEmpiricalTimeInRangePct(
  rt: ConfigView,
  activeBinSeries: ReadonlyArray<number>,
  halfWidthBins: number,
): number {
  return estimateEmpiricalTimeInRange({
    activeBinSeries,
    halfWidthBins,
    coldStartPrior: coldStartInRangePrior(rt),
  }).timeInRangePct;
}

export async function resolvePositionRealizedTimeInRangePct(
  rt: TimeInRangeView,
  positionId: string,
): Promise<number | null> {
  const resolved = await resolvePositionRealizedTimeInRangePrimary(
    {
      scanIntervalMs: rt.config.scanIntervalMs,
      defaultFloorMs: DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS,
      overrideMs: rt.config.minYieldExitAgeMs,
    },
    rt.positionRangeStatsCache.get(positionId),
  );
  return resolved.fraction;
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function configThresholdsFrom(rt: ConfigView): EvolvableThresholds {
  return {
    minFeeIlRatio: rt.config.minFeeIlRatio,
    volumeAuthThreshold: rt.config.volumeAuthThreshold,
    minBinUtilization: rt.config.minBinUtilization,
  };
}

export function laneIdOf(mode: string | null | undefined): LaneId {
  return laneIdOfMode(mode);
}

export function prospectiveLaneFor(
  rt: ProspectiveLaneView,
  poolAddress: string,
  hotLaneOwnsPool: boolean,
  isLaunchPool: boolean,
): LaneId {
  return prospectiveLaneId({
    hotLaneOwnsPool,
    isFallenAngel: rt.fallenAngelCandidatePools.has(poolAddress),
    isLaunch: isLaunchPool || rt.launchScanPools.has(poolAddress),
  });
}

export function thresholdsFor(rt: LaneThresholdsView, pos: PositionRecord): EvolvableThresholds {
  return rt.laneThresholds[laneIdOf(pos.positionMode)];
}

export function readFiniteLaneNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: The preceding runtime branch establishes the asserted primitive type.
  const number = value as number;
  return Number.isFinite(number) ? number : null;
}

export function parseLaneThresholdsJson(raw: string): EvolvableThresholds | null {
  const parsed = parseJsonMetadata(raw);
  if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
  // SAFETY: The tag check above establishes a plain object; fields are re-validated below.
  const rec = parsed as LaneThresholdsRecord;
  const minFeeIlRatio = readFiniteLaneNumber(rec.minFeeIlRatio);
  const volumeAuthThreshold = readFiniteLaneNumber(rec.volumeAuthThreshold);
  const minBinUtilization = readFiniteLaneNumber(rec.minBinUtilization);
  if (minFeeIlRatio === null || volumeAuthThreshold === null || minBinUtilization === null) {
    return null;
  }
  return clampEvolvedThresholds({ minFeeIlRatio, volumeAuthThreshold, minBinUtilization });
}

export function parseSignalWeightsJson(raw: string): SignalWeights | null {
  const parsed = parseJsonMetadata(raw);
  if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
  // SAFETY: The tag check above establishes a plain object; fields are re-validated below.
  const rec = parsed as SignalWeightsRecord;
  const feeIlRatio = readFiniteLaneNumber(rec.feeIlRatio);
  const volumeAuthenticity = readFiniteLaneNumber(rec.volumeAuthenticity);
  const binUtilization = readFiniteLaneNumber(rec.binUtilization);
  const tvlUsd = readFiniteLaneNumber(rec.tvlUsd);
  const tvlVelocity = readFiniteLaneNumber(rec.tvlVelocity);
  const updatedAt = readFiniteLaneNumber(rec.updatedAt);
  if (
    feeIlRatio === null ||
    volumeAuthenticity === null ||
    binUtilization === null ||
    tvlUsd === null ||
    tvlVelocity === null ||
    updatedAt === null
  ) {
    return null;
  }
  return { feeIlRatio, volumeAuthenticity, binUtilization, tvlUsd, tvlVelocity, updatedAt };
}

/** Per-position marks included in the currently seeded baseline equity. */
export function buildDailySeedContributions(
  rt: DailySeedView,
  day: string,
): DailyBaselineSeedContributions {
  const contributions: Record<string, number> = {};
  for (const pos of rt.trackedPositions.values()) {
    contributions[pos.positionId] =
      Number.isFinite(pos.currentValueUsd) && pos.currentValueUsd > 0 ? pos.currentValueUsd : 0;
  }
  return { day, contributions };
}

/**
 * SOL twin of the empty-reap baseline correction: the seeded USD
 * contribution converted at the seed-time SOL price is the position's SOL
 * baseline contribution. Returns the corrected SOL baseline, or null when
 * the SOL side is unknown / no correction applies.
 */
export function solBaselineAfterEmptyReapCorrection(
  rt: BaselineSolView,
  input: {
    readonly seededContributionUsd: number | undefined;
    readonly reapDay: string;
    readonly positionTimestampMs: number;
  },
): number | null {
  if (rt.dailyBaselineEquitySol === null || input.seededContributionUsd === undefined) return null;
  const solContribution = usdToSol(input.seededContributionUsd, rt.dailyBaselineSolPriceUsd);
  if (solContribution === null) return null;
  const correctedSol = applyEmptyReapBaselineCorrection({
    baselineDay: rt.dailyBaselineDay,
    baselineEquityUsd: rt.dailyBaselineEquitySol,
    reapDay: input.reapDay,
    reapMarkUsd: solContribution,
    isEmptyReap: true,
    positionTimestampMs: input.positionTimestampMs,
    seededContributionUsd: solContribution,
  });
  return correctedSol.adjusted ? correctedSol.equityUsd : null;
}
