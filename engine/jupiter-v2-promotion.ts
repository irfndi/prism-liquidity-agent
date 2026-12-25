import {
  JUPITER_V2_SHADOW_EVIDENCE_MAX_COUNT_KEYS,
  type JupiterV2ShadowEvidenceCounters,
  type JupiterV2ShadowEvidenceEntry,
  type JupiterV2ShadowEvidenceStore,
} from "./jupiter-v2-evidence.js";

/**
 * Pure Jupiter Swap V2 promotion-gate evaluator (Issue #498 Part 1).
 *
 * Consumes the bounded shadow A/B evidence ledger and decides whether the
 * evidence is strong enough to promote Swap V2 beyond shadow observation.
 * Thresholds are pre-registered code constants (no environment knobs) and
 * unknown/missing evidence fails closed (`NOT_READY`). The verdict is
 * diagnostic/preflight only: it never flips config/mode or enables live V2
 * execution.
 */

export interface JupiterV2PromotionThresholds {
  /** Minimum verified V2 quote comparisons required. */
  readonly minSamples: number;
  /** Minimum span between the oldest and newest retained evidence entry. */
  readonly minWindowDays: number;
  /** Minimum local invariant pass rate over verified quotes (default 1 = zero tolerance). */
  readonly minInvariantPassRate: number;
  /** Maximum tolerated share of `fallback-v1` shadow decisions. */
  readonly maxFallbackRate: number;
  /** Mean net expected-output delta (bps) must be strictly greater than this. */
  readonly minMeanDeltaBps: number;
  /** Minimum share of comparable quotes where V2 net expected output beats v1. */
  readonly minWinRate: number;
}

export const JUPITER_V2_PROMOTION_THRESHOLDS: Readonly<JupiterV2PromotionThresholds> =
  Object.freeze({
    minSamples: 100,
    minWindowDays: 14,
    minInvariantPassRate: 1,
    maxFallbackRate: 0.25,
    minMeanDeltaBps: 0,
    minWinRate: 0.5,
  });

const DAY_MS = 86_400_000;

interface JupiterV2SampleSizeCriterion {
  readonly pass: boolean;
  readonly known: boolean;
  readonly sampleCount: number;
  readonly quoteCount: number;
  readonly requiredQuotes: number;
  readonly reason: string;
}

interface JupiterV2WindowSpanCriterion {
  readonly pass: boolean;
  readonly known: boolean;
  readonly windowDays: number | null;
  readonly requiredDays: number;
  readonly reason: string;
}

interface JupiterV2InvariantPassRateCriterion {
  readonly pass: boolean;
  readonly known: boolean;
  readonly passRate: number | null;
  readonly requiredRate: number;
  readonly quoteCount: number;
  readonly failures: number;
  readonly reason: string;
}

interface JupiterV2FallbackRateCriterion {
  readonly pass: boolean;
  readonly known: boolean;
  readonly rate: number | null;
  readonly maxRate: number;
  readonly sampleCount: number;
  readonly fallbackCount: number;
  readonly reason: string;
}

interface JupiterV2NetImprovementCriterion {
  readonly pass: boolean;
  readonly known: boolean;
  readonly meanDeltaBps: number | null;
  readonly requiredMeanDeltaBps: number;
  readonly winRate: number | null;
  readonly requiredWinRate: number;
  readonly deltaSampleCount: number;
  readonly requiredDeltaSamples: number;
  readonly reason: string;
}

interface JupiterV2PromotionGateCriteria {
  readonly sampleSize: JupiterV2SampleSizeCriterion;
  readonly windowSpan: JupiterV2WindowSpanCriterion;
  readonly invariantPassRate: JupiterV2InvariantPassRateCriterion;
  readonly fallbackRate: JupiterV2FallbackRateCriterion;
  readonly netImprovement: JupiterV2NetImprovementCriterion;
}

export interface JupiterV2ReasonCount {
  readonly reason: string;
  readonly count: number;
}

export interface JupiterV2RouterCount {
  readonly router: string;
  readonly count: number;
}

interface JupiterV2PromotionGateStats {
  readonly sampleCount: number;
  readonly quoteCount: number;
  readonly invariantFailures: number;
  readonly invariantPassRate: number | null;
  readonly fallbackCount: number;
  readonly fallbackRate: number | null;
  readonly v2DecisionCount: number;
  readonly v1DecisionCount: number;
  readonly windowStartAtMs: number | null;
  readonly windowEndAtMs: number | null;
  readonly windowDays: number | null;
  readonly deltaSampleCount: number;
  readonly meanDeltaBps: number | null;
  readonly medianDeltaBps: number | null;
  readonly minDeltaBps: number | null;
  readonly maxDeltaBps: number | null;
  readonly winRate: number | null;
  readonly improvedCount: number;
  readonly worseCount: number;
  readonly tieCount: number;
  readonly meanLatencyMs: number | null;
  readonly totalPriorityFeeLamports: number;
  readonly fallbackReasons: ReadonlyArray<JupiterV2ReasonCount>;
  readonly routerCounts: ReadonlyArray<JupiterV2RouterCount>;
  readonly lifetimeRecorded: number;
  readonly counters: JupiterV2ShadowEvidenceCounters;
}

type JupiterV2PromotionVerdict = "READY" | "NOT_READY";

export interface JupiterV2PromotionGateReport {
  readonly verdict: JupiterV2PromotionVerdict;
  readonly generatedAtMs: number;
  readonly thresholds: JupiterV2PromotionThresholds;
  readonly criteria: JupiterV2PromotionGateCriteria;
  readonly stats: JupiterV2PromotionGateStats;
  readonly reasons: ReadonlyArray<string>;
  /** This gate is preflight evidence only; live execution wiring stays blocked. */
  readonly liveExecutionEnabled: false;
  readonly note: string;
}

export interface EvaluateJupiterV2PromotionGateOptions {
  readonly nowMs?: number | undefined;
  readonly thresholds?: Partial<JupiterV2PromotionThresholds> | undefined;
}

const PROMOTION_NOTE =
  "READY/NOT_READY is an observational evidence-gate verdict only; it never flips " +
  "JUPITER_SWAP_V2_MODE or enables live Swap V2 execution. Live V2 execution wiring stays " +
  "blocked until a follow-up change consumes passing shadow evidence and formal/audit gates pass.";

function resolveThresholds(
  overrides: Partial<JupiterV2PromotionThresholds> | undefined,
): JupiterV2PromotionThresholds {
  const base = JUPITER_V2_PROMOTION_THRESHOLDS;
  if (overrides === undefined) return base;
  const pick = (value: number | undefined, fallback: number): number =>
    value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
  return {
    minSamples: Math.floor(pick(overrides.minSamples, base.minSamples)),
    minWindowDays: pick(overrides.minWindowDays, base.minWindowDays),
    minInvariantPassRate: pick(overrides.minInvariantPassRate, base.minInvariantPassRate),
    maxFallbackRate: pick(overrides.maxFallbackRate, base.maxFallbackRate),
    minMeanDeltaBps: pick(overrides.minMeanDeltaBps, base.minMeanDeltaBps),
    minWinRate: pick(overrides.minWinRate, base.minWinRate),
  };
}

function mean(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function median(sortedValues: ReadonlyArray<number>): number | null {
  if (sortedValues.length === 0) return null;
  const middle = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) return sortedValues[middle] ?? null;
  const lower = sortedValues[middle - 1];
  const upper = sortedValues[middle];
  if (lower === undefined || upper === undefined) return null;
  return (lower + upper) / 2;
}

function countBy(
  values: ReadonlyArray<string>,
): ReadonlyArray<{ readonly key: string; readonly count: number }> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, JUPITER_V2_SHADOW_EVIDENCE_MAX_COUNT_KEYS)
    .map(([key, count]) => ({ key, count }));
}

function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`;
}

function formatBps(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(2)}bps`;
}

interface JupiterV2DeltaStats {
  readonly count: number;
  readonly mean: number | null;
  readonly median: number | null;
  readonly min: number | null;
  readonly max: number | null;
  readonly winRate: number | null;
  readonly improvedCount: number;
  readonly worseCount: number;
  readonly tieCount: number;
}

function deltaStats(entries: ReadonlyArray<JupiterV2ShadowEvidenceEntry>): JupiterV2DeltaStats {
  const values: number[] = [];
  for (const entry of entries) {
    if (!entry.verified || !entry.invariantOk) continue;
    if (entry.deltaBps === null || !Number.isFinite(entry.deltaBps)) continue;
    values.push(entry.deltaBps);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const improvedCount = values.filter((value) => value > 0).length;
  const worseCount = values.filter((value) => value < 0).length;
  const tieCount = values.filter((value) => value === 0).length;
  return {
    count: values.length,
    mean: mean(values),
    median: median(sorted),
    min: sorted[0] ?? null,
    max: sorted.length > 0 ? (sorted[sorted.length - 1] ?? null) : null,
    winRate: values.length > 0 ? improvedCount / values.length : null,
    improvedCount,
    worseCount,
    tieCount,
  };
}

/**
 * Evaluate the promotion gate over recorded shadow evidence. Pure and
 * deterministic: no clock reads beyond the optional `nowMs` label, no I/O,
 * never mutates evidence or configuration.
 */
// oxlint-disable-next-line complexity -- five-criterion pre-registered gate with explicit fail-closed reasons.
export function evaluateJupiterV2PromotionGate(
  evidence: JupiterV2ShadowEvidenceStore,
  options: EvaluateJupiterV2PromotionGateOptions = {},
): JupiterV2PromotionGateReport {
  const thresholds = resolveThresholds(options.thresholds);
  const entries = evidence.entries;
  const sampleCount = entries.length;
  const quotes = entries.filter((entry) => entry.verified);
  const quoteCount = quotes.length;
  const invariantFailures = quotes.filter((entry) => !entry.invariantOk).length;
  const invariantPassRate = quoteCount > 0 ? (quoteCount - invariantFailures) / quoteCount : null;
  const fallbackCount = entries.filter((entry) => entry.decision === "fallback-v1").length;
  const fallbackRate = sampleCount > 0 ? fallbackCount / sampleCount : null;
  const v2DecisionCount = entries.filter((entry) => entry.decision === "v2").length;
  const v1DecisionCount = entries.filter((entry) => entry.decision === "v1").length;

  const timestamps = entries.map((entry) => entry.at);
  const windowStartAtMs = timestamps.length > 0 ? Math.min(...timestamps) : null;
  const windowEndAtMs = timestamps.length > 0 ? Math.max(...timestamps) : null;
  const windowDays =
    windowStartAtMs !== null && windowEndAtMs !== null && sampleCount >= 2
      ? (windowEndAtMs - windowStartAtMs) / DAY_MS
      : null;

  const deltas = deltaStats(entries);
  const latency = mean(entries.map((entry) => entry.latencyMs));
  let totalPriorityFeeLamports = 0;
  for (const entry of entries) totalPriorityFeeLamports += entry.priorityFeeLamports;
  const fallbackReasonKeys: string[] = [];
  const routerKeys: string[] = [];
  for (const entry of entries) {
    if (entry.fallbackReason !== null) fallbackReasonKeys.push(entry.fallbackReason);
    if (entry.router !== null) routerKeys.push(entry.router);
  }

  const sampleSizePass = sampleCount > 0 && quoteCount >= thresholds.minSamples;
  const sampleSizeKnown = sampleCount > 0;
  const sampleSizeReason =
    sampleCount === 0
      ? "sampleSize: no shadow evidence recorded"
      : sampleSizePass
        ? `sampleSize: ${quoteCount} verified quotes >= ${thresholds.minSamples}`
        : `sampleSize: ${quoteCount} verified quotes < required ${thresholds.minSamples} (${sampleCount} samples)`;

  const windowSpanPass =
    windowDays !== null && windowDays >= thresholds.minWindowDays && sampleCount >= 2;
  const windowSpanReason =
    windowDays === null
      ? "windowSpan: unknown (fewer than 2 samples)"
      : windowSpanPass
        ? `windowSpan: ${windowDays.toFixed(2)}d >= ${thresholds.minWindowDays}d`
        : `windowSpan: ${windowDays.toFixed(2)}d < required ${thresholds.minWindowDays}d`;

  const invariantPass =
    invariantPassRate !== null && invariantPassRate >= thresholds.minInvariantPassRate;
  const invariantReason =
    invariantPassRate === null
      ? "invariantPassRate: unknown (no verified quotes)"
      : invariantPass
        ? `invariantPassRate: ${formatPercent(invariantPassRate)} >= ${formatPercent(thresholds.minInvariantPassRate)} (${invariantFailures} failures)`
        : `invariantPassRate: ${formatPercent(invariantPassRate)} < required ${formatPercent(thresholds.minInvariantPassRate)} (${invariantFailures} failure(s) of ${quoteCount} verified quotes)`;

  const fallbackPass = fallbackRate !== null && fallbackRate <= thresholds.maxFallbackRate;
  const fallbackReason =
    fallbackRate === null
      ? "fallbackRate: unknown (no samples)"
      : fallbackPass
        ? `fallbackRate: ${formatPercent(fallbackRate)} <= ${formatPercent(thresholds.maxFallbackRate)} (${fallbackCount}/${sampleCount})`
        : `fallbackRate: ${formatPercent(fallbackRate)} > max ${formatPercent(thresholds.maxFallbackRate)} (${fallbackCount}/${sampleCount})`;

  const netImprovementPass =
    deltas.count >= thresholds.minSamples &&
    deltas.mean !== null &&
    deltas.mean > thresholds.minMeanDeltaBps &&
    deltas.winRate !== null &&
    deltas.winRate >= thresholds.minWinRate;
  const netImprovementKnown = deltas.count > 0;
  const netImprovementReason =
    deltas.count === 0
      ? "netImprovement: unknown (no comparable verified quotes with finite deltaBps)"
      : netImprovementPass
        ? `netImprovement: mean ${formatBps(deltas.mean)} > ${thresholds.minMeanDeltaBps}bps, winRate ${formatPercent(deltas.winRate ?? 0)} >= ${formatPercent(thresholds.minWinRate)} (${deltas.count} quotes)`
        : `netImprovement: mean ${formatBps(deltas.mean)} / winRate ${deltas.winRate === null ? "n/a" : formatPercent(deltas.winRate)} (${deltas.count}/${thresholds.minSamples} delta samples; required mean > ${thresholds.minMeanDeltaBps}bps and winRate >= ${formatPercent(thresholds.minWinRate)})`;

  const criteria: JupiterV2PromotionGateCriteria = {
    sampleSize: {
      pass: sampleSizePass,
      known: sampleSizeKnown,
      sampleCount,
      quoteCount,
      requiredQuotes: thresholds.minSamples,
      reason: sampleSizeReason,
    },
    windowSpan: {
      pass: windowSpanPass,
      known: windowDays !== null,
      windowDays,
      requiredDays: thresholds.minWindowDays,
      reason: windowSpanReason,
    },
    invariantPassRate: {
      pass: invariantPass,
      known: invariantPassRate !== null,
      passRate: invariantPassRate,
      requiredRate: thresholds.minInvariantPassRate,
      quoteCount,
      failures: invariantFailures,
      reason: invariantReason,
    },
    fallbackRate: {
      pass: fallbackPass,
      known: fallbackRate !== null,
      rate: fallbackRate,
      maxRate: thresholds.maxFallbackRate,
      sampleCount,
      fallbackCount,
      reason: fallbackReason,
    },
    netImprovement: {
      pass: netImprovementPass,
      known: netImprovementKnown,
      meanDeltaBps: deltas.mean,
      requiredMeanDeltaBps: thresholds.minMeanDeltaBps,
      winRate: deltas.winRate,
      requiredWinRate: thresholds.minWinRate,
      deltaSampleCount: deltas.count,
      requiredDeltaSamples: thresholds.minSamples,
      reason: netImprovementReason,
    },
  };

  const reasons: string[] = [];
  if (!criteria.sampleSize.pass) reasons.push(criteria.sampleSize.reason);
  if (!criteria.windowSpan.pass) reasons.push(criteria.windowSpan.reason);
  if (!criteria.invariantPassRate.pass) reasons.push(criteria.invariantPassRate.reason);
  if (!criteria.fallbackRate.pass) reasons.push(criteria.fallbackRate.reason);
  if (!criteria.netImprovement.pass) reasons.push(criteria.netImprovement.reason);

  return {
    verdict: reasons.length === 0 ? "READY" : "NOT_READY",
    generatedAtMs: options.nowMs ?? Date.now(),
    thresholds,
    criteria,
    stats: {
      sampleCount,
      quoteCount,
      invariantFailures,
      invariantPassRate,
      fallbackCount,
      fallbackRate,
      v2DecisionCount,
      v1DecisionCount,
      windowStartAtMs,
      windowEndAtMs,
      windowDays,
      deltaSampleCount: deltas.count,
      meanDeltaBps: deltas.mean,
      medianDeltaBps: deltas.median,
      minDeltaBps: deltas.min,
      maxDeltaBps: deltas.max,
      winRate: deltas.winRate,
      improvedCount: deltas.improvedCount,
      worseCount: deltas.worseCount,
      tieCount: deltas.tieCount,
      meanLatencyMs: latency,
      totalPriorityFeeLamports,
      fallbackReasons: countBy(fallbackReasonKeys).map(({ key, count }) => ({
        reason: key,
        count,
      })),
      routerCounts: countBy(routerKeys).map(({ key, count }) => ({ router: key, count })),
      lifetimeRecorded: evidence.counters.totalRecorded,
      counters: evidence.counters,
    },
    reasons,
    liveExecutionEnabled: false,
    note: PROMOTION_NOTE,
  };
}
