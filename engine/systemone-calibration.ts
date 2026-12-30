/**
 * Observed-event labels for System One calibration (pure).
 *
 * A Noul prediction (drain risk / wash manipulation / spike exhaustion) can
 * only be scored against an event that was actually observed after the
 * verdict — never against PnL. These labels are derived at position close
 * from the pool's own `pool_snapshots` time series over the holding window
 * [openedAt, closedAt]. Every label is fail-open UNKNOWN (`null`) unless the
 * snapshots prove the event or its clear absence:
 *
 * - drainRisk: TVL collapse — last TVL below 50% of the window peak => true;
 *   last TVL at or above 80% of both entry TVL and window peak => false;
 *   between the bands (or <2 finite points) => null.
 * - washManipulation: wash-like burst that collapsed — peak daily turnover
 *   (volume24h / TVL) at or above 5x with last turnover at or below 25% of
 *   peak => true; peak turnover below 2x (never wash-like) => false; else
 *   null. Measured volume only (datapi / geckoterminal snapshots).
 * - spikeExhaustion: fee spike that exhausted — peak annualized fee APR
 *   (fees24h x 365 / TVL x 100) at or above 500% with last fee APR at or
 *   below 25% of peak => true; peak fee APR below 100% (no spike) => false;
 *   else null. Measured fees only (datapi snapshots — the only source with
 *   real per-pool fees; modeled/heuristic fees never label).
 */

import {
  quantizeUsdToNano,
  systemOneLabelsKernel,
  type ScoringKernelDeps,
} from "./blood-scoring-kernels.js";
import { createLogger } from "./logger.js";

const logger = createLogger("systemone-calibration");

export interface SystemOneObservedEventLabels {
  readonly drainRisk: boolean | null;
  readonly washManipulation: boolean | null;
  readonly spikeExhaustion: boolean | null;
}

export interface SystemOneSnapshotPoint {
  readonly timestamp: number;
  readonly tvlUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly fees24hUsd: number | null;
  readonly statsSource?: string | null | undefined;
}

export const SYSTEMONE_OBSERVED_LABELS_SOURCE = "pool_snapshots:v1";

const SYSTEMONE_LABEL_THRESHOLDS = {
  drainCollapseRatio: 0.5,
  drainClearRatio: 0.8,
  washPeakTurnover: 5,
  washClearTurnover: 2,
  washCollapseRatio: 0.25,
  spikePeakAprPct: 500,
  spikeClearAprPct: 100,
  spikeCollapseRatio: 0.25,
} as const;

const UNKNOWN_LABELS: SystemOneObservedEventLabels = {
  drainRisk: null,
  washManipulation: null,
  spikeExhaustion: null,
};

function finitePositive(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function sortedWindow(
  snapshots: ReadonlyArray<SystemOneSnapshotPoint>,
  openedAt: number,
  closedAt: number,
): ReadonlyArray<SystemOneSnapshotPoint> {
  return snapshots
    .filter(
      (point) =>
        Number.isFinite(point.timestamp) &&
        point.timestamp >= openedAt &&
        point.timestamp <= closedAt,
    )
    .slice()
    .sort((a, b) => a.timestamp - b.timestamp);
}

function drainLabel(window: ReadonlyArray<SystemOneSnapshotPoint>): boolean | null {
  const tvls = window
    .map((point) => finitePositive(point.tvlUsd))
    .filter((value): value is number => value !== null);
  if (tvls.length < 2) return null;
  const entryTvl = tvls[0]!;
  const peakTvl = Math.max(...tvls);
  const lastTvl = tvls[tvls.length - 1]!;
  if (lastTvl < SYSTEMONE_LABEL_THRESHOLDS.drainCollapseRatio * peakTvl) return true;
  if (
    lastTvl >= SYSTEMONE_LABEL_THRESHOLDS.drainClearRatio * entryTvl &&
    lastTvl >= SYSTEMONE_LABEL_THRESHOLDS.drainClearRatio * peakTvl
  ) {
    return false;
  }
  return null;
}

function isMeasuredVolumeSource(point: SystemOneSnapshotPoint): boolean {
  return point.statsSource === "datapi" || point.statsSource === "geckoterminal";
}

function washLabel(window: ReadonlyArray<SystemOneSnapshotPoint>): boolean | null {
  const turnovers = window.flatMap((point) => {
    if (!isMeasuredVolumeSource(point)) return [];
    const tvl = finitePositive(point.tvlUsd);
    const volume = finiteNonNegative(point.volume24hUsd);
    return tvl === null || volume === null ? [] : [volume / tvl];
  });
  if (turnovers.length < 2) return null;
  const peak = Math.max(...turnovers);
  const last = turnovers[turnovers.length - 1]!;
  if (
    peak >= SYSTEMONE_LABEL_THRESHOLDS.washPeakTurnover &&
    last <= SYSTEMONE_LABEL_THRESHOLDS.washCollapseRatio * peak
  ) {
    return true;
  }
  if (peak < SYSTEMONE_LABEL_THRESHOLDS.washClearTurnover) return false;
  return null;
}

function spikeLabel(window: ReadonlyArray<SystemOneSnapshotPoint>): boolean | null {
  const feeAprs = window.flatMap((point) => {
    // Fees are measured ONLY from the Data API (see systemone-report.ts).
    if (point.statsSource !== "datapi") return [];
    const tvl = finitePositive(point.tvlUsd);
    const fees = finiteNonNegative(point.fees24hUsd);
    return tvl === null || fees === null ? [] : [((fees * 365) / tvl) * 100];
  });
  if (feeAprs.length < 2) return null;
  const peak = Math.max(...feeAprs);
  const last = feeAprs[feeAprs.length - 1]!;
  if (
    peak >= SYSTEMONE_LABEL_THRESHOLDS.spikePeakAprPct &&
    last <= SYSTEMONE_LABEL_THRESHOLDS.spikeCollapseRatio * peak
  ) {
    return true;
  }
  if (peak < SYSTEMONE_LABEL_THRESHOLDS.spikeClearAprPct) return false;
  return null;
}

/**
 * Derive observed labels for one holding window. Unknown inputs (no opened/
 * closed anchors, <2 in-window snapshots, unmeasured sources) stay `null` —
 * an unobserved event is never guessed in either direction.
 */
export function deriveObservedEventLabels(input: {
  readonly openedAt: number | null;
  readonly closedAt: number | null;
  readonly snapshots: ReadonlyArray<SystemOneSnapshotPoint>;
}): SystemOneObservedEventLabels {
  const { openedAt, closedAt } = input;
  if (
    openedAt === null ||
    closedAt === null ||
    !Number.isFinite(openedAt) ||
    !Number.isFinite(closedAt) ||
    closedAt < openedAt
  ) {
    return UNKNOWN_LABELS;
  }
  const window = sortedWindow(input.snapshots, openedAt, closedAt);
  if (window.length < 2) return UNKNOWN_LABELS;
  return {
    drainRisk: drainLabel(window),
    washManipulation: washLabel(window),
    spikeExhaustion: spikeLabel(window),
  };
}

function labelSourceCode(source: string | null | undefined): 0 | 1 | 2 {
  if (source === "datapi") return 1;
  if (source === "geckoterminal") return 2;
  return 0;
}

function projectLabelPoint(point: SystemOneSnapshotPoint) {
  const tvl = finitePositive(point.tvlUsd);
  const volume = finiteNonNegative(point.volume24hUsd);
  const fees = finiteNonNegative(point.fees24hUsd);
  return {
    source: labelSourceCode(point.statsSource),
    tvlKnown: tvl !== null,
    tvlNano: tvl !== null ? quantizeUsdToNano(tvl) : 0,
    volumeKnown: volume !== null,
    volumeNano: volume !== null ? quantizeUsdToNano(volume) : 0,
    feesKnown: fees !== null,
    feesNano: fees !== null ? quantizeUsdToNano(fees) : 0,
  };
}

function labelFromCode(code: 0 | 1 | 2): boolean | null {
  return code === 0 ? null : code === 1;
}

/**
 * Blood-primary observed-event labels: the drain / wash / spike classification
 * dispatches to the `scoring` kernel family over nano-USD projections of the
 * windowed snapshot series. Kernel failure or an off-grid input falls back to
 * the retained TypeScript oracle.
 */
export async function deriveObservedEventLabelsPrimary(
  input: {
    readonly openedAt: number | null;
    readonly closedAt: number | null;
    readonly snapshots: ReadonlyArray<SystemOneSnapshotPoint>;
  },
  deps: ScoringKernelDeps = {},
): Promise<SystemOneObservedEventLabels> {
  const { openedAt, closedAt } = input;
  if (
    openedAt === null ||
    closedAt === null ||
    !Number.isFinite(openedAt) ||
    !Number.isFinite(closedAt) ||
    closedAt < openedAt
  ) {
    return UNKNOWN_LABELS;
  }
  const window = sortedWindow(input.snapshots, openedAt, closedAt);
  if (window.length < 2) return UNKNOWN_LABELS;
  try {
    const codes = await systemOneLabelsKernel(window.map(projectLabelPoint), deps);
    return {
      drainRisk: labelFromCode(codes.drain),
      washManipulation: labelFromCode(codes.wash),
      spikeExhaustion: labelFromCode(codes.spike),
    };
  } catch (error) {
    logger.debug(
      `[scoring] System One label primary kernel unavailable; using the TypeScript oracle (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
    return deriveObservedEventLabels(input);
  }
}
