/**
 * Pure range-width and time-in-range statistics.
 *
 * Two sources of range truth live here:
 * - `estimateEmpiricalTimeInRange`: a rolling-origin estimator over observed
 *   active-bin history. It replaces the old silent `timeInRangePct = 1`
 *   default that over-stated OOR-heavy ranges (a range that spends half its
 *   time out of range was priced as if fees accrued 100% of the time).
 * - `computeGeometricTotalWidthPct`: exact DLMM geometric width
 *   `((1 + binStep / 10000)^(2 * halfWidthBins) - 1) * 100`, plus a reusable
 *   gate check that rejects ranges truncated below `MIN_RANGE_HALF_WIDTH_PCT`.
 *
 * Realized lifetime counters (`inRangeMs`, `trackedRangeMs`) are persisted in
 * the generic metadata table keyed per position and reset when a rebalance
 * establishes a new range.
 */

/** Conservative cold-start prior: strictly below 1 — never silently 100%. */
export const DEFAULT_COLD_START_IN_RANGE_PCT = 0.65;
/** Default subsequent snapshots inspected per rolling origin. */
const DEFAULT_TIME_IN_RANGE_HORIZON_STEPS = 6;
/** Minimum rolling-origin samples before the estimate is considered empirical. */
const DEFAULT_TIME_IN_RANGE_MIN_SAMPLES = 5;
/** Meteora single-position width cap (bins) mirrored by strategy-service. */
export const RANGE_WIDTH_GATE_MAX_BINS = 70;

interface EmpiricalTimeInRangeInput {
  /** Active-bin observations, oldest first. */
  readonly activeBinSeries: ReadonlyArray<number>;
  /** Hypothetical symmetric range half-width in bins around each origin. */
  readonly halfWidthBins: number;
  /** How many subsequent snapshots each origin looks ahead (default 6). */
  readonly horizonSteps?: number | undefined;
  /** Minimum evaluated origins before trusting the empirical mean (default 5). */
  readonly minSamples?: number | undefined;
  /**
   * Cold-start prior as a FRACTION in [0, 1) (default 0.65). Values >= 1 are
   * clamped below 1 so a cold start can never claim perfect in-range time.
   */
  readonly coldStartPrior?: number | undefined;
}

interface EmpiricalTimeInRangeResult {
  /**
   * Fraction of time in range, in [0, 1] — matches fee-capture's
   * `timeInRangePct` units (NOT the 0–100 display percent in pnl.ts).
   * On cold start this is the conservative prior, strictly < 1.
   */
  readonly timeInRangePct: number;
  /** Number of rolling-origin samples that produced a fraction. */
  readonly sampleCount: number;
  /** True only when sampleCount >= minSamples; false = cold-start prior. */
  readonly empirical: boolean;
}

function normalizeColdStartPrior(prior: number | undefined): number {
  if (prior === undefined || !Number.isFinite(prior)) {
    return DEFAULT_COLD_START_IN_RANGE_PCT;
  }
  if (prior <= 0) return 0;
  // Never allow a cold start to silently become 1.0.
  if (prior >= 1) return 0.99;
  return prior;
}

function positiveIntegerOrDefault(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.floor(value));
}

/**
 * Rolling-origin empirical time-in-range estimate.
 *
 * For each historical snapshot `t` (except the last), center a hypothetical
 * range at `[bin_t - halfWidthBins, bin_t + halfWidthBins]` and measure the
 * fraction of the next up-to-`horizonSteps` snapshots that stay inside it.
 * Average those per-origin fractions. When fewer than `minSamples` origins
 * exist (cold start), return the conservative prior (`empirical: false`) —
 * never 1.0.
 *
 * Fail-safe on invalid inputs (non-array, non-finite bins, negative half
 * width): returns the cold-start prior with `sampleCount: 0`.
 */
function isValidTimeInRangeSeries(series: ReadonlyArray<number>, halfWidthBins: number): boolean {
  if (!Array.isArray(series)) return false;
  if (!Number.isFinite(halfWidthBins) || halfWidthBins < 0) return false;
  if (series.length < 2) return false;
  return series.every((bin) => Number.isFinite(bin));
}

function rollingOriginInRangeSum(
  series: ReadonlyArray<number>,
  halfWidthBins: number,
  horizonSteps: number,
) {
  let fractionSum = 0;
  let sampleCount = 0;
  for (let t = 0; t < series.length - 1; t++) {
    const center = series[t]!;
    const lower = center - halfWidthBins;
    const upper = center + halfWidthBins;
    const end = Math.min(series.length - 1, t + horizonSteps);
    let inside = 0;
    let total = 0;
    for (let j = t + 1; j <= end; j++) {
      total++;
      const future = series[j]!;
      if (future >= lower && future <= upper) inside++;
    }
    if (total === 0) continue;
    fractionSum += inside / total;
    sampleCount++;
  }
  return { fractionSum, sampleCount };
}

export function estimateEmpiricalTimeInRange(
  input: EmpiricalTimeInRangeInput,
): EmpiricalTimeInRangeResult {
  const prior = normalizeColdStartPrior(input.coldStartPrior);
  const coldStart = (sampleCount: number): EmpiricalTimeInRangeResult => ({
    timeInRangePct: prior,
    sampleCount,
    empirical: false,
  });
  if (!isValidTimeInRangeSeries(input.activeBinSeries, input.halfWidthBins)) {
    return coldStart(0);
  }
  const horizonSteps = positiveIntegerOrDefault(
    input.horizonSteps,
    DEFAULT_TIME_IN_RANGE_HORIZON_STEPS,
  );
  const minSamples = positiveIntegerOrDefault(input.minSamples, DEFAULT_TIME_IN_RANGE_MIN_SAMPLES);
  const { fractionSum, sampleCount } = rollingOriginInRangeSum(
    input.activeBinSeries,
    input.halfWidthBins,
    horizonSteps,
  );
  if (sampleCount < minSamples) return coldStart(sampleCount);
  const timeInRangePct = Math.min(1, Math.max(0, fractionSum / sampleCount));
  return { timeInRangePct, sampleCount, empirical: true };
}

/**
 * Exact geometric total price width of a DLMM range: lower to upper factor
 * `(1 + binStep/10000)^(2*halfWidthBins)`, expressed as percent.
 * Returns 0 on non-finite/negative half width or non-positive bin step.
 */
export function computeGeometricTotalWidthPct(halfWidthBins: number, binStep: number): number {
  if (
    !Number.isFinite(halfWidthBins) ||
    halfWidthBins < 0 ||
    !Number.isFinite(binStep) ||
    binStep <= 0
  ) {
    return 0;
  }
  return ((1 + binStep / 10_000) ** (2 * halfWidthBins) - 1) * 100;
}

/** Required total geometric width percent for `±pct` (each side) coverage. */
function requiredTotalWidthPctForCoveragePct(minRangeHalfWidthPct: number): number {
  if (!Number.isFinite(minRangeHalfWidthPct) || minRangeHalfWidthPct <= 0) return 0;
  return ((1 + minRangeHalfWidthPct / 100) ** 2 - 1) * 100;
}

/** Exact bin half-width needed to span `±minRangeHalfWidthPct` each side. */
function requiredHalfWidthBinsForCoveragePct(
  binStep: number,
  minRangeHalfWidthPct: number,
): number {
  if (
    !Number.isFinite(binStep) ||
    binStep <= 0 ||
    !Number.isFinite(minRangeHalfWidthPct) ||
    minRangeHalfWidthPct <= 0
  ) {
    return 0;
  }
  const step = 1 + binStep / 10_000;
  return Math.max(0, Math.ceil(Math.log(1 + minRangeHalfWidthPct / 100) / Math.log(step)));
}

/**
 * Geometric price coverage each side for a `halfWidthBins` half-range at
 * `binStep`: `((1 + binStep/10000)^halfWidthBins - 1) * 100`. Returns 0 on
 * non-finite/negative half width or non-positive bin step.
 */
export function computeGeometricHalfWidthPct(halfWidthBins: number, binStep: number): number {
  if (
    !Number.isFinite(halfWidthBins) ||
    halfWidthBins < 0 ||
    !Number.isFinite(binStep) ||
    binStep <= 0
  ) {
    return 0;
  }
  return ((1 + binStep / 10_000) ** halfWidthBins - 1) * 100;
}

/**
 * Minimum integer binStep whose `halfCap`-bin half-range can span
 * `minRangeHalfWidthPct` each side under the venue single-position width cap
 * (`maxWidthBins`, default 70 → half-width 34):
 *   `ceil(((1 + pct/100)^(1/halfCap) - 1) * 10000)`.
 * Returns null when the coverage floor is off/invalid or the cap is degenerate.
 * A configured floor above the default 5% can imply a binStep above every
 * standard pool — e.g. 25% each side needs binStep >= 66, so every pool with
 * binStep <= 50 is rejected at `[range-width]`.
 */
export function minBinStepForRangeHalfWidthPct(
  minRangeHalfWidthPct: number,
  maxWidthBins: number = RANGE_WIDTH_GATE_MAX_BINS,
): number | null {
  if (!Number.isFinite(minRangeHalfWidthPct) || minRangeHalfWidthPct <= 0) return null;
  const maxBins =
    Number.isFinite(maxWidthBins) && maxWidthBins > 0
      ? Math.floor(maxWidthBins)
      : RANGE_WIDTH_GATE_MAX_BINS;
  const halfCap = Math.floor((maxBins - 1) / 2);
  if (!(halfCap > 0)) return null;
  const required = ((1 + minRangeHalfWidthPct / 100) ** (1 / halfCap) - 1) * 10_000;
  if (!Number.isFinite(required)) return null;
  // Tolerance keeps an exact integer boundary from rounding up on float noise.
  return Math.ceil(required - 1e-9);
}

interface RangeWidthGateInput {
  readonly binStep: number;
  readonly halfWidthBins: number;
  readonly minRangeHalfWidthPct: number;
  /** Venue single-position width cap in bins (default 70 → half-cap 34). */
  readonly maxWidthBins?: number | undefined;
}

interface RangeWidthGateResult {
  readonly ok: boolean;
  readonly totalWidthPct: number;
  readonly requiredTotalWidthPct: number;
  readonly requiredHalfWidthBins: number;
  readonly reason: string | null;
}

/**
 * Geometric total-width gate for `MIN_RANGE_HALF_WIDTH_PCT > 0`.
 *
 * The historical coverage floor was silently truncated to the Meteora 70-bin
 * cap (`halfCap = 34` bins): on a fine-binStep pool (SOL/USDC binStep 4) a
 * 5%-per-side floor wants ~122 bins, so the resolver clamped to 34 bins
 * (~±1.4%, 2.75% total) and entered an ultra-tight range anyway. This check
 * compares the ACTUAL geometric total width against the requested coverage
 * and returns an auditable `[range-width]` rejection instead of entering.
 */
export function rangeWidthGateCheck(input: RangeWidthGateInput): RangeWidthGateResult {
  const totalWidthPct = computeGeometricTotalWidthPct(input.halfWidthBins, input.binStep);
  const minPct = input.minRangeHalfWidthPct;
  if (!Number.isFinite(minPct) || minPct <= 0) {
    return {
      ok: true,
      totalWidthPct,
      requiredTotalWidthPct: 0,
      requiredHalfWidthBins: 0,
      reason: null,
    };
  }
  const requiredTotalWidthPct = requiredTotalWidthPctForCoveragePct(minPct);
  const requiredHalfWidthBins = requiredHalfWidthBinsForCoveragePct(input.binStep, minPct);
  if (!Number.isFinite(input.binStep) || input.binStep <= 0) {
    return {
      ok: true,
      totalWidthPct,
      requiredTotalWidthPct,
      requiredHalfWidthBins,
      reason: null,
    };
  }
  if (totalWidthPct + 1e-9 >= requiredTotalWidthPct) {
    return {
      ok: true,
      totalWidthPct,
      requiredTotalWidthPct,
      requiredHalfWidthBins,
      reason: null,
    };
  }
  const maxWidthBins =
    input.maxWidthBins !== undefined &&
    Number.isFinite(input.maxWidthBins) &&
    input.maxWidthBins > 0
      ? Math.floor(input.maxWidthBins)
      : RANGE_WIDTH_GATE_MAX_BINS;
  const halfCap = Math.floor((maxWidthBins - 1) / 2);
  const capDetail =
    requiredHalfWidthBins > halfCap
      ? `Meteora ${maxWidthBins}-bin single-position cap (half-width ${halfCap} bins) prevents the requested coverage`
      : `resolved half-width ${input.halfWidthBins} bins is below the ${requiredHalfWidthBins}-bin coverage requirement`;
  return {
    ok: false,
    totalWidthPct,
    requiredTotalWidthPct,
    requiredHalfWidthBins,
    reason: `[range-width] resolved ${input.halfWidthBins}-bin half-width (binStep ${input.binStep}) spans ${totalWidthPct.toFixed(2)}% total price width, below MIN_RANGE_HALF_WIDTH_PCT ${minPct}% each side (${requiredTotalWidthPct.toFixed(2)}% total, needs ${requiredHalfWidthBins} bins) — ${capDetail}; ENTER/REBALANCE skipped`,
  };
}

// ─── Realized lifetime time-in-range counters (position metadata) ─────────────

const POSITION_RANGE_STATS_KEY_PREFIX = "position_range_stats:";

export interface PositionRangeStats {
  readonly inRangeMs: number;
  readonly trackedRangeMs: number;
  readonly lastObservedAtMs: number;
}

export function positionRangeStatsMetadataKey(positionId: string): string {
  return `${POSITION_RANGE_STATS_KEY_PREFIX}${positionId}`;
}

interface PositionRangeStatsJson {
  readonly inRangeMs?: number;
  readonly trackedRangeMs?: number;
  readonly lastObservedAtMs?: number;
}

function nonNegativeStatsValue(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}

export function parsePositionRangeStats(raw: string | null | undefined): PositionRangeStats | null {
  if (raw == null || raw === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    // SAFETY: JSON payload is validated field-by-field below; accessing fields on a
    // non-object primitive yields undefined and is rejected by nonNegativeStatsValue.
    const record = parsed as Partial<PositionRangeStatsJson> | null;
    if (record === null || record === undefined) return null;
    const inRangeMs = nonNegativeStatsValue(record.inRangeMs);
    const trackedRangeMs = nonNegativeStatsValue(record.trackedRangeMs);
    const lastObservedAtMs = nonNegativeStatsValue(record.lastObservedAtMs);
    if (inRangeMs === null || trackedRangeMs === null || lastObservedAtMs === null) return null;
    return { inRangeMs, trackedRangeMs, lastObservedAtMs };
  } catch {
    return null;
  }
}

export function resetPositionRangeStats(nowMs: number): PositionRangeStats {
  const at = Number.isFinite(nowMs) && nowMs >= 0 ? nowMs : 0;
  return { inRangeMs: 0, trackedRangeMs: 0, lastObservedAtMs: at };
}

/**
 * Advance the lifetime counters by the elapsed observation interval.
 * First observation seeds the clock with zero elapsed time. Clock skew
 * (now < lastObservedAt) adds zero and never moves the timestamp backwards.
 */
export function advancePositionRangeStats(
  previous: PositionRangeStats | null,
  observation: { readonly nowMs: number; readonly inRange: boolean },
): PositionRangeStats {
  const now = Number.isFinite(observation.nowMs) && observation.nowMs >= 0 ? observation.nowMs : 0;
  if (previous === null) return resetPositionRangeStats(now);
  const elapsed = now > previous.lastObservedAtMs ? now - previous.lastObservedAtMs : 0;
  return {
    inRangeMs: previous.inRangeMs + (observation.inRange ? elapsed : 0),
    trackedRangeMs: previous.trackedRangeMs + elapsed,
    lastObservedAtMs: Math.max(previous.lastObservedAtMs, now),
  };
}

/**
 * Minimum realized observation window before lifetime range counters are
 * trusted over the empirical estimate: a freshly opened below-spot dip band
 * records one 60s out-of-range observation (inRangeMs=0) and would otherwise
 * report 0% time-in-range and be net-bleed-exited minutes after entry.
 */
export const DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS = 15 * 60_000;

/**
 * Effective minimum realized observation window before lifetime range
 * counters are trusted: `max(5 scan intervals, default floor)`, optionally
 * SHORTENED by an explicit `MIN_YIELD_EXIT_AGE_MS` override (including 0 in
 * tests). The override can only clamp the window down — it never inflates a
 * short observation into a trusted one (`min`, never `max`).
 * Lean twin: `realized_tir_min_tracked_ms` in Kernels.lean.
 */
export function resolveRealizedTimeInRangeMinTrackedMs(input: {
  readonly scanIntervalMs?: number | undefined;
  readonly defaultFloorMs?: number | undefined;
  readonly overrideMs?: number | undefined;
}): number {
  const scanIntervalMs = finiteNonNegativeOr(input.scanIntervalMs, 60_000);
  const defaultFloorMs = finiteNonNegativeOr(
    input.defaultFloorMs,
    DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS,
  );
  const fiveScanMs = 5 * scanIntervalMs;
  const baseMinTrackedMs = Math.max(
    Number.isFinite(fiveScanMs) ? fiveScanMs : defaultFloorMs,
    defaultFloorMs,
  );
  if (!Number.isFinite(input.overrideMs) || (input.overrideMs ?? 0) < 0) {
    return baseMinTrackedMs;
  }
  return Math.min(input.overrideMs ?? baseMinTrackedMs, baseMinTrackedMs);
}

function finiteNonNegativeOr(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) return fallback;
  return value;
}

/**
 * Realized lifetime in-range fraction in [0,1]; null when not yet observed or
 * when `minTrackedMs > 0` and the observed window is shorter than it.
 */
export function timeInRangeFractionFromStats(
  stats: PositionRangeStats | null | undefined,
  minTrackedMs = 0,
): number | null {
  if (stats == null || !(stats.trackedRangeMs > 0)) return null;
  if (minTrackedMs > 0 && stats.trackedRangeMs < minTrackedMs) return null;
  if (!Number.isFinite(stats.inRangeMs) || stats.inRangeMs < 0) return null;
  return Math.min(1, Math.max(0, stats.inRangeMs / stats.trackedRangeMs));
}
