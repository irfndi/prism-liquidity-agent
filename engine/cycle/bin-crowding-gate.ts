import {
  binCrowdingVerdict,
  computeBinCrowding,
  BIN_CROWDING_DEFAULT_MAX_CONTESTED_BINS,
  BIN_CROWDING_DEFAULT_MIN_WEIGHTED_SHARE,
  BIN_CROWDING_DEFAULT_MIN_WORST_BIN_SHARE,
  type BinCrowdingConfig,
  type BinCrowdingMetrics,
  type BinCrowdingVerdict,
} from "../bin-crowding.js";
import type { ValuedBinUsd } from "../fee-capture.js";

/**
 * Active-bin crowding ENTER gate (wires `engine/bin-crowding.ts` into the
 * shared ENTER tail).
 *
 * Capacity-style by contract: a crowded range is a low-share entry, not an
 * execution failure, so the caller skips the ENTER (audited `[bin-crowding]`,
 * warning memory) and the pool re-qualifies next cycle. EXIT never consults
 * this module — crowding is an entry-quality fact.
 *
 * Every unknown input (bins not fetched/priceable, degenerate range) fails
 * OPEN: the screen is a quality refinement, never a fabricated rejection.
 */

export interface BinCrowdingGateConfig {
  readonly enabled: boolean;
  readonly minWeightedProRataShare?: number | undefined;
  readonly minWorstBinShare?: number | undefined;
  readonly maxContestedBinCount?: number | undefined;
  readonly horizonBins?: number | undefined;
}

export interface BinCrowdingGateInput {
  readonly config: BinCrowdingGateConfig;
  /** USD-valued bin reserves fetched THIS cycle (null = unavailable). */
  readonly valuedBins: ReadonlyArray<ValuedBinUsd> | null | undefined;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  /** FINALIZED entry size (post risk/allocation caps). */
  readonly positionSizeUsd: number;
}

export interface BinCrowdingGateResult {
  readonly blocked: boolean;
  readonly reason: string;
  readonly metrics: BinCrowdingMetrics | null;
  readonly verdict: BinCrowdingVerdict | null;
}

/** Default visit-decay scale (bins) when the operator does not override it. */
export const BIN_CROWDING_DEFAULT_HORIZON_BINS = 10;

/** Narrow source shape (AppConfig-compatible) for the gate builder. */
export interface BinCrowdingConfigSource {
  readonly binCrowdingEnabled?: boolean | undefined;
  readonly binCrowdingMinWeightedShare?: number | undefined;
  readonly binCrowdingMinWorstBinShare?: number | undefined;
  readonly binCrowdingMaxContestedBins?: number | undefined;
  readonly binCrowdingHorizonBins?: number | undefined;
}

/** Resolve AppConfig knobs into one concrete gate config. */
export function binCrowdingGateConfig(source: BinCrowdingConfigSource): BinCrowdingGateConfig {
  return {
    enabled: source.binCrowdingEnabled === true,
    minWeightedProRataShare:
      source.binCrowdingMinWeightedShare ?? BIN_CROWDING_DEFAULT_MIN_WEIGHTED_SHARE,
    minWorstBinShare:
      source.binCrowdingMinWorstBinShare ?? BIN_CROWDING_DEFAULT_MIN_WORST_BIN_SHARE,
    maxContestedBinCount:
      source.binCrowdingMaxContestedBins ?? BIN_CROWDING_DEFAULT_MAX_CONTESTED_BINS,
    horizonBins: source.binCrowdingHorizonBins ?? BIN_CROWDING_DEFAULT_HORIZON_BINS,
  };
}

/** Resolve the operator knobs to concrete thresholds (kernel defaults). */
export function binCrowdingVerdictConfig(config: BinCrowdingGateConfig): BinCrowdingConfig {
  return {
    enabled: config.enabled,
    minWeightedProRataShare:
      config.minWeightedProRataShare ?? BIN_CROWDING_DEFAULT_MIN_WEIGHTED_SHARE,
    minWorstBinShare: config.minWorstBinShare ?? BIN_CROWDING_DEFAULT_MIN_WORST_BIN_SHARE,
    maxContestedBinCount: config.maxContestedBinCount ?? BIN_CROWDING_DEFAULT_MAX_CONTESTED_BINS,
  };
}

function pass(reason: string): BinCrowdingGateResult {
  return { blocked: false, reason, metrics: null, verdict: null };
}

/**
 * Evaluate the opt-in crowding gate for one prospective entry.
 *
 * Disabled → allow (`disabled`). Unknown bins or a degenerate range/share →
 * allow with an explanatory reason (fail open). Otherwise the pure verdict
 * decides, and a block carries the human-readable blocker list.
 */
export function evaluateBinCrowdingGate(input: BinCrowdingGateInput): BinCrowdingGateResult {
  if (!input.config.enabled) return pass("disabled");
  const bins = input.valuedBins;
  if (bins == null || bins.length === 0) return pass("bin reserves unavailable");
  const metrics = computeBinCrowding(
    bins,
    input.activeBinId,
    { lowerBinId: input.lowerBinId, upperBinId: input.upperBinId },
    input.positionSizeUsd,
    input.config.horizonBins ?? BIN_CROWDING_DEFAULT_HORIZON_BINS,
  );
  const verdict = binCrowdingVerdict(metrics, binCrowdingVerdictConfig(input.config));
  return {
    blocked: verdict.blockEnter,
    reason: verdict.reason,
    metrics,
    verdict,
  };
}
