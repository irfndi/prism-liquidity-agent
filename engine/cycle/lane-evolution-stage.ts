/**
 * Per-lane threshold and signal-weight evolution stages over explicit narrow
 * interfaces (#889). Each stage takes the state slice it reads and returns the
 * next state slice, so the runtime carries state fields rather than closures
 * capturing the whole runtime. Behaviour matches the former
 * startup-and-hydration closures.
 */
import * as Effect from "effect/Effect";
import type { AppConfig } from "../config-service.js";
import { EVOLVED_LANE_THRESHOLD_PREFIX } from "../db/signals.js";
import type { DbApi } from "../services.js";
import {
  type EvolvableThresholds,
  LANE_IDS,
  type LaneId,
  type LaneOutcomeRecord,
  computeSignalWeights,
  evolveThresholds,
  refreshConfigBackedThresholds,
} from "../strategy-service.js";
import type { SignalWeights } from "../types.js";
import { logger } from "./cycle-support.js";
import { configThresholdsFrom, laneIdOf } from "./runtime-lane-helpers.js";

export interface ThresholdRefreshState {
  readonly config: AppConfig;
  readonly evolvedThresholds: EvolvableThresholds;
  readonly laneThresholds: Record<LaneId, EvolvableThresholds>;
  readonly globalThresholdsEvolved: boolean;
  readonly evolvedLaneThresholds: ReadonlySet<LaneId>;
}

export interface ThresholdRefreshOutcome {
  readonly evolvedThresholds: EvolvableThresholds;
  readonly laneThresholds: Record<LaneId, EvolvableThresholds>;
}

export interface LaneThresholdEvolutionState {
  readonly config: AppConfig;
  readonly db: DbApi;
  readonly laneThresholds: Record<LaneId, EvolvableThresholds>;
  readonly evolvedLaneThresholds: ReadonlySet<LaneId>;
}

export interface LaneThresholdEvolutionOutcome {
  readonly laneThresholds: Record<LaneId, EvolvableThresholds>;
  readonly evolvedLaneThresholds: Set<LaneId>;
}

export interface LaneSignalWeightState {
  readonly config: AppConfig;
  readonly db: DbApi;
  readonly laneSignalWeights: Record<LaneId, SignalWeights>;
}

export interface LaneSignalWeightOutcome {
  readonly laneSignalWeights: Record<LaneId, SignalWeights>;
}

/**
 * Rebase config-backed thresholds after a cycle-boundary config reload. The
 * screener reads `config` live, but these copies do not: without this a
 * reloaded VOLUME_AUTH_THRESHOLD/MIN_BIN_UTILIZATION would admit a pool in the
 * screener and then gate it out in `gatePoolQuality`. Provenance-marked values
 * (persisted rows or an evolution pass) are preserved.
 */
export function refreshThresholdsAfterReload(
  state: ThresholdRefreshState,
): ThresholdRefreshOutcome {
  const refreshed = refreshConfigBackedThresholds(
    { global: state.evolvedThresholds, lanes: state.laneThresholds },
    { globalEvolved: state.globalThresholdsEvolved, evolvedLanes: state.evolvedLaneThresholds },
    configThresholdsFrom(state),
  );
  const laneThresholds = { ...state.laneThresholds };
  for (const lane of LANE_IDS) laneThresholds[lane] = refreshed.lanes[lane];
  return { evolvedThresholds: refreshed.global, laneThresholds };
}

/** Per-lane evolution pass over the same outcome window as the global one. */
export function evolveLaneThresholds(
  state: LaneThresholdEvolutionState,
  outcomes: ReadonlyArray<LaneOutcomeRecord>,
): Effect.Effect<LaneThresholdEvolutionOutcome, never> {
  return Effect.gen(function* () {
    const laneThresholds = { ...state.laneThresholds };
    const evolvedLaneThresholds = new Set<LaneId>(state.evolvedLaneThresholds);
    for (const lane of LANE_IDS) {
      const laneOutcomes = outcomes.filter((o) => laneIdOf(o.positionMode) === lane);
      const laneResult = evolveThresholds(laneOutcomes, laneThresholds[lane], {
        maxChangePct: state.config.evolutionMaxChangePct,
        minOutcomes: state.config.evolutionInterval,
      });
      if (!laneResult.changed) continue;
      laneThresholds[lane] = laneResult.thresholds;
      evolvedLaneThresholds.add(lane);
      yield* state.db
        .setMetadata(
          `${EVOLVED_LANE_THRESHOLD_PREFIX}${lane}`,
          JSON.stringify(laneResult.thresholds),
        )
        .pipe(Effect.catch(() => Effect.void));
      logger.info("[threshold-evolution] Evolved lane thresholds", {
        lane,
        minFeeIlRatio: laneResult.thresholds.minFeeIlRatio.toFixed(3),
        volumeAuthThreshold: laneResult.thresholds.volumeAuthThreshold.toFixed(3),
        minBinUtilization: laneResult.thresholds.minBinUtilization.toFixed(3),
      });
    }
    return { laneThresholds, evolvedLaneThresholds };
  });
}

export function evolveLaneSignalWeights(
  state: LaneSignalWeightState,
  outcomes: ReadonlyArray<LaneOutcomeRecord>,
): Effect.Effect<LaneSignalWeightOutcome, never> {
  return Effect.gen(function* () {
    const laneSignalWeights = { ...state.laneSignalWeights };
    for (const lane of LANE_IDS) {
      const laneOutcomes = outcomes.filter((o) => laneIdOf(o.positionMode) === lane);
      const laneWeights = computeSignalWeights(laneOutcomes, laneSignalWeights[lane], {
        windowDays: state.config.signalWeightWindowDays,
        minOutcomes: state.config.signalWeightMinOutcomes,
        boostFactor: state.config.signalWeightBoostFactor,
        decayFactor: state.config.signalWeightDecayFactor,
        weightFloor: state.config.signalWeightFloor,
        weightCeiling: state.config.signalWeightCeiling,
      });
      if (laneWeights.updatedAt === laneSignalWeights[lane].updatedAt) continue;
      laneSignalWeights[lane] = laneWeights;
      yield* state.db
        .setMetadata(`signal_weights:${lane}`, JSON.stringify(laneWeights))
        .pipe(Effect.catch(() => Effect.void));
    }
    return { laneSignalWeights };
  });
}
