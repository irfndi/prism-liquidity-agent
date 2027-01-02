/**
 * Replay configuration: live AppConfig defaults, evolved thresholds, and the
 * hot-window lane config. Kept pure except the fail-open DB/Config reads.
 */
import { existsSync } from "node:fs";
import * as Effect from "effect/Effect";
import { ConfigLive, ConfigService, type AppConfig } from "../../engine/config-service.js";
import { DbLive } from "../../engine/db-service.js";
import { createLogger } from "../../engine/logger.js";
import { DbService } from "../../engine/services.js";
import { resolveHotWindowSizeBand } from "../../engine/cycle/launch-helpers.js";
import type { HotWindowConfig } from "../../engine/hot-window.js";
import { clampEvolvedThresholds, type EvolvableThresholds } from "../../engine/strategy-service.js";
import { detectEnabledUnmodeledReplayLanes, type UnmodeledReplayLane } from "./replay-lanes.js";
import type { BacktestConfig } from "./types.js";

const log = createLogger("Backtest");

/**
 * Resolved hot-window lane config for replay (AX-P), mirroring live
 * buildHotWindowConfig (program.ts) exactly minus the flash volume spike:
 * size band via resolveHotWindowSizeBand, then the same operator defaults.
 * Null when the lane is off (default) so every consumer stays on the
 * pre-lane path — the synthetic golden cannot move.
 */
export function resolveReplayHotWindowConfig(cfg: BacktestConfig): HotWindowConfig | null {
  if (cfg.hotWindowEnabled !== true) return null;
  return {
    enabled: true,
    ...resolveHotWindowSizeBand(
      cfg.hotWindowEntrySizeUsd,
      cfg.hotWindowMaxPoolTvlUsd,
      cfg.hotWindowMinPoolTvlUsd,
      cfg.hotWindowPrintingRatio1h,
    ),
    minSharePct: cfg.hotWindowMinSharePct ?? 0.005,
    maxSharePct: cfg.hotWindowMaxSharePct ?? 0.05,
    holdMaxMs: cfg.hotWindowHoldMaxMs ?? 1_800_000,
    maxTripsPerDay: cfg.hotWindowMaxTripsPerDay ?? 30,
    dailyLossHaltUsd: cfg.hotWindowDailyLossHaltUsd ?? 3,
    maxOpen: cfg.hotWindowMaxOpen ?? 2,
  };
}

/** Replay input for the opt-in hot-window single-sided SOL bid lane. */
export interface ReplayHotWindowSolBidConfig {
  readonly enabled: boolean;
  readonly depthPct?: number | undefined;
  readonly topOffsetPct?: number | undefined;
  readonly runawayPct?: number | undefined;
  readonly exitOnBelowRange?: boolean | undefined;
}

/** Resolve the SOL bid knobs from replay config (enabled only when set). */
export function resolveReplayHotWindowSolBidConfig(
  cfg: BacktestConfig,
): ReplayHotWindowSolBidConfig {
  return {
    enabled: cfg.hotWindowSingleSidedSolEnabled === true,
    depthPct: cfg.hotWindowSolBidDepthPct,
    topOffsetPct: cfg.hotWindowSolBidTopOffsetPct,
    runawayPct: cfg.hotWindowSolBidRunawayPct,
    exitOnBelowRange: cfg.hotWindowSolBidExitOnBelowRange,
  };
}

/**
 * Load evolved thresholds from a replay DB's metadata (AX-P), clamped into
 * the live evolution bands exactly like live loadEvolvedThresholds (a
 * pre-band row — auth 1.01 / fee-IL 5.21 observed live — must not wedge
 * replay gates either). Fail-open null on any read error (static defaults).
 */
export async function loadEvolvedReplayThresholds(
  dbPath: string,
): Promise<EvolvableThresholds | null> {
  // Reading the evolved-threshold metadata must never CREATE a ledger: a
  // mistyped/missing replay DB would otherwise appear as an empty database
  // and the survivorship report would say "no snapshots" instead of
  // "db-missing". The snapshot loader reports the missing ledger explicitly.
  if (!existsSync(dbPath)) return null;
  const layer = DbLive(dbPath);
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    return yield* db.getEvolvedThresholds();
  });
  try {
    const stored = await Effect.runPromise(Effect.provide(effect, layer));
    return stored === null ? null : clampEvolvedThresholds(stored);
  } catch (err) {
    log.warn("Failed to load evolved thresholds — static defaults apply", {
      dbPath,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function definedPartial<T extends object>(
  entries: ReadonlyArray<readonly [keyof T, T[keyof T] | undefined]>,
): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of entries) {
    if (value !== undefined) {
      // SAFETY: each tuple is built adjacent to its owning property with that property's value type.
      out[key] = value as T[keyof T];
    }
  }
  return out;
}

/**
 * B4: map the real AppConfig risk/range/execution parameters into replay
 * defaults so the backtest cannot silently diverge from the live engine's
 * configured gates and cost model.
 */
export function backtestDefaultsFromAppConfig(app: AppConfig): Partial<BacktestConfig> {
  return definedPartial<BacktestConfig>([
    ["stopLossPct", app.stopLossPct],
    ["maxPerPoolAllocationPct", app.maxPerPoolAllocationPct],
    ["maxRebalanceRangeBins", app.maxRebalanceRangeBins],
    ["minFeeIlRatio", app.minFeeIlRatio],
    ["weightedEntryScoreThreshold", app.weightedEntryScoreThreshold],
    ["confidenceThreshold", app.confidenceThreshold],
    ["volumeAuthThreshold", app.volumeAuthThreshold],
    ["entryVolumeAuthMin", app.entryVolumeAuthMin],
    ["minBinUtilization", app.minBinUtilization],
    ["maxEntrySizeUsd", app.maxEntrySizeUsd],
    ["maxEntrySizePct", app.maxEntrySizePct],
    ["entrySizeFloorUsd", app.entrySizeFloorUsd],
    ["minEntrySizeUsd", app.minEntrySizeUsd],
    ["minEntrySizePct", app.minEntrySizePct],
    ["maxNegativeDriftBins", app.marketScanMaxNegativeDriftBins],
    ["minPoolTvlUsd", app.minPoolTvlUsd],
    ["momentumReferenceBins", app.entryMomentumReferenceBins],
    ["momentumConfBoost", app.entryMomentumConfBoost],
    ["trailingStopPct", app.trailingStopPct],
    ["trailingStopConfirmCycles", app.trailingStopConfirmCycles],
    ["minYieldExitAgeMs", app.minYieldExitAgeMs],
    ["yieldRegressionPct", app.yieldRegressionExitPct],
    ["feeDecayExitEnabled", app.feeDecayExitEnabled],
    ["feeDecayExitPct", app.feeDecayExitPct],
    ["feeDecayExitMinAgeMs", app.feeDecayExitMinAgeMs],
    ["ilProtectionEnabled", app.ilProtectionEnabled],
    ["ilDominanceExitFactor", app.ilDominanceExitFactor],
    ["ilDominanceMinUsd", app.ilDominanceMinUsd],
    ["minRebalanceIntervalMs", app.minRebalanceIntervalMs],
    ["minPriceCoveragePct", app.minRangeHalfWidthPct],
    ["taExhaustionEnabled", app.taExhaustionEnabled],
    ["taRsiThreshold", app.taExhaustionRsiThreshold],
    ["taMinHoldMs", app.taExhaustionMinHoldMs],
    ["taMinNetUsd", app.taExhaustionMinNetUsd],
    ["taMinNetPct", app.taExhaustionMinNetPct],
    ["taMaturityFloor", app.taExhaustionMaturityFloor],
    ["expectedProfitMinNetUsd", app.expectedProfitMinNetUsd],
    ["expectedProfitHoldingMs", app.expectedProfitHoldingMs],
    ["taRoundTripSwapCostPct", app.runnerSwapCostPct],
    ["taRoundTripHarvestCostUsd", app.feeCaptureHarvestCostUsd],
    ["taRoundTripTxCostUsd", app.harvestTxCostUsdEst],
    ["taConversionCostPct", app.feeCaptureConversionCostPct],
    ["paperSwapCostPct", app.runnerSwapCostPct],
    ["paperTxCostUsd", app.harvestTxCostUsdEst],
    ["paperPriorityFeeUsd", app.paperPriorityFeeUsd],
    ["paperRentLockLamports", app.paperRentLockLamports],
    ["paperExitShortfallBps", app.paperExitShortfallBps],
    ["paperHarvestCostUsd", app.feeCaptureHarvestCostUsd],
    ["paperConversionCostPct", app.feeCaptureConversionCostPct],
    ["paperFeeDestination", app.feeDestination],
    ["paperUseLiveSolPrice", app.paperUseLiveSolPrice],
    ["maxExitImpactPct", app.settlementMaxImpactPct],
    ["solPriceUsd", app.solPriceUsd],
    ["hotWindowSingleSidedSolEnabled", app.hotWindowSingleSidedSolEnabled],
    ["hotWindowSolBidDepthPct", app.hotWindowSolBidDepthPct],
    ["hotWindowSolBidTopOffsetPct", app.hotWindowSolBidTopOffsetPct],
    ["hotWindowSolBidRunawayPct", app.hotWindowSolBidRunawayPct],
    ["hotWindowSolBidExitOnBelowRange", app.hotWindowSolBidExitOnBelowRange],
    ["takeProfitEnabled", app.takeProfitEnabled],
    ["takeProfitPct", app.takeProfitPct],
    ["takeProfitMinNetUsd", app.takeProfitMinNetUsd],
    ["tpRearmEnabled", app.tpRearmEnabled],
    ["tpRearmWindowMs", app.tpRearmWindowMs],
    ["tpRearmDipPct", app.tpRearmDipPct],
    ["winReentryMinNetUsd", app.winReentryMinNetUsd],
    ["entryDistribution", replayEntryDistribution(app.entryStrategyType)],
    ["normalEntryBelowSpotBidaskEnabled", app.normalEntryBelowSpotBidaskEnabled],
    ["normalBidaskTopOffsetPct", app.normalBidaskTopOffsetPct],
    ["normalBidaskMinBandBins", app.normalBidaskMinBandBins],
    ["normalBidaskRunawayPct", app.normalBidaskRunawayPct],
    ["normalBidaskMaxHoldHours", app.normalBidaskMaxHoldHours],
    ["normalBidaskFilledMaxHoldHours", app.normalBidaskFilledMaxHoldHours],
    ["solBidResearchEnabled", app.solBidResearchEnabled],
    ["solBidResearchDepthPct", app.solBidResearchDepthPct],
    ["solBidResearchExitSwapCostPct", app.solBidResearchExitSwapCostPct],
    ["launchPositionMaxSizeUsd", app.launchPositionMaxSizeUsd],
    ["entrySizeWalletFraction", app.entrySizeWalletFraction],
    ["entrySizeTvlFraction", app.entrySizeTvlFraction],
    ["launchExecutionEnabled", app.launchExecutionEnabled],
    ["launchTimeboxHours", app.launchTimeboxHours],
    ["launchVolumeDecayExitPct", app.launchVolumeDecayExitPct],
    ["launchRunnerDrawdownPct", app.launchRunnerDrawdownPct],
    ["launchExitDrawdownPct", app.launchExitDrawdownPct],
    ["launchStaleExitMinutes", app.launchStaleExitMinutes],
    ["launchTakeProfitPct", app.launchTakeProfitPct],
    ["runnerChaseUpEnabled", app.runnerChaseUpEnabled],
    ["runnerChaseUpEveryBins", app.runnerChaseUpEveryBins],
    ["marketScanRunnerMinDriftBins", app.marketScanRunnerMinDriftBins],
  ]);
}

/**
 * Replay deposit distribution from the live entry strategy. Explicit
 * `bidask`/`curve` shapes carry over; `auto` resolves to `spot` offline (the
 * live pick needs the external TA signal).
 */
function replayEntryDistribution(
  entryStrategyType: AppConfig["entryStrategyType"],
): "spot" | "curve" | "bidask" {
  return entryStrategyType === "bidask" || entryStrategyType === "curve"
    ? entryStrategyType
    : "spot";
}

/** Merge AppConfig defaults under explicit cfg fields (undefined cfg never shadows). */
export function mergeBacktestDefaults(
  cfg: BacktestConfig,
  defaults: Partial<BacktestConfig>,
): BacktestConfig {
  return { ...defaults, ...cfg };
}

export interface LiveBacktestConfig {
  readonly defaults: Partial<BacktestConfig>;
  readonly unmodeledLanes: ReadonlyArray<UnmodeledReplayLane>;
}

export async function loadLiveBacktestConfig(): Promise<LiveBacktestConfig> {
  try {
    const app = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return yield* ConfigService;
        }),
        ConfigLive,
      ),
    );
    return {
      defaults: backtestDefaultsFromAppConfig(app),
      unmodeledLanes: detectEnabledUnmodeledReplayLanes(app),
    };
  } catch (err) {
    log.warn("Failed to load live AppConfig defaults — static replay defaults apply", {
      err: err instanceof Error ? err.message : String(err),
    });
    return { defaults: {}, unmodeledLanes: [] };
  }
}
