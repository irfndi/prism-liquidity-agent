/**
 * Markout + fee-regime + position-PnL helpers (R25 #5/#6, R28, R31). Pure.
 *
 * Three independent concerns live here because each is a deterministic input
 * for PR C's wiring and none of them touches IO:
 *
 * 1. Markouts: post-entry (and sign-adjusted post-exit) price movement at
 *    15m/1h/4h horizons, summarized per cohort as mean ± standard error. A
 *    horizon with no observation at/after the target time is UNKNOWN (null) —
 *    never interpolated or carried forward.
 * 2. Meteora dynamic-fee regime: `dynamic_fee_pct` is the VARIABLE fee only
 *    (R28, live-verified). The regime ratio is therefore
 *    `dynamicFeePct / baseFeePct` with NO base subtraction; a self-percentile
 *    burst damper flags a print above its own history, and a fee-death signal
 *    requires the ratio to stay under a floor for consecutive observations.
 * 3. Trailing-stop arming, "converted to quote above range", and USD-or-SOL
 *    position PnL evaluation (the SOL-denomination leak fix): a USD-only close
 *    cannot produce a SOL figure, and a SOL figure must divide basis by the
 *    ENTRY SOL price and proceeds by the EXIT SOL price — never a constant.
 */

// ─── Markouts ────────────────────────────────────────────────────────────────

export interface PriceObservation {
  readonly atMs: number;
  readonly price: number;
}

type MarkoutSide = "entry" | "exit";

interface MarkoutReference {
  readonly atMs: number;
  readonly price: number;
  /** Entry (post-buy, adverse = price falls) or exit (post-sell, adverse = price rises). */
  readonly side?: MarkoutSide | undefined;
}

interface MarkoutHorizonResult {
  readonly horizonMs: number;
  readonly observedAtMs: number | null;
  readonly price: number | null;
  /** Sign-adjusted percent move; null when no post-horizon observation exists. */
  readonly markoutPct: number | null;
}

/** Named horizons measured by the markout pipeline. */
export const MARKOUT_HORIZONS = [
  { key: "15m", horizonMs: 15 * 60_000 },
  { key: "1h", horizonMs: 60 * 60_000 },
  { key: "4h", horizonMs: 4 * 60 * 60_000 },
] as const;

type MarkoutHorizonKey = (typeof MARKOUT_HORIZONS)[number]["key"];

function positivePrice(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function signFor(reference: MarkoutReference): 1 | -1 {
  return reference.side === "exit" ? -1 : 1;
}

/**
 * Earliest valid observation at/after `targetMs`, or null. `observations` is
 * ascending by `atMs` (see `observationsOf` in report-analytics.ts); the
 * lower bound is binary-searched, then any invalid entries at that index are
 * skipped without rescanning the earlier history.
 */
function firstObservationAtOrAfter(
  observations: ReadonlyArray<PriceObservation>,
  targetMs: number,
): PriceObservation | null {
  let low = 0;
  let high = observations.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (observations[mid]!.atMs < targetMs) low = mid + 1;
    else high = mid;
  }
  for (let index = low; index < observations.length; index += 1) {
    const observation = observations[index]!;
    if (!Number.isFinite(observation.atMs) || !positivePrice(observation.price)) continue;
    return observation;
  }
  return null;
}

/**
 * Markout at one horizon. `markoutPct` is sign-adjusted by `reference.side`:
 * an entry is measured as (future − reference)/reference, an exit as the
 * negative (a lower price after selling is a positive markout — the seller
 * avoided the decline).
 *
 * `observationFloorMs` is the oldest observation the caller still holds: when
 * a bounded history was trimmed, a horizon whose target falls at/before the
 * floor lost the print that describes it, so the horizon is UNKNOWN instead of
 * measuring a much later price as a short-horizon move.
 */
export function computeHorizonMarkout(
  reference: MarkoutReference,
  observations: ReadonlyArray<PriceObservation>,
  horizonMs: number,
  observationFloorMs?: number | null,
): MarkoutHorizonResult {
  const unknown: MarkoutHorizonResult = {
    horizonMs,
    observedAtMs: null,
    price: null,
    markoutPct: null,
  };
  if (!Number.isFinite(reference.atMs) || !positivePrice(reference.price)) return unknown;
  if (!Number.isFinite(horizonMs) || horizonMs <= 0) return unknown;
  const targetMs = reference.atMs + horizonMs;
  if (
    observationFloorMs !== null &&
    observationFloorMs !== undefined &&
    Number.isFinite(observationFloorMs) &&
    targetMs <= observationFloorMs
  ) {
    return unknown;
  }
  const observation = firstObservationAtOrAfter(observations, targetMs);
  if (observation === null) return unknown;
  const rawPct = ((observation.price - reference.price) / reference.price) * 100;
  return {
    horizonMs,
    observedAtMs: observation.atMs,
    price: observation.price,
    markoutPct: rawPct * signFor(reference),
  };
}

export interface MarkoutRow extends MarkoutReference {
  readonly cohort: string;
  readonly observations: ReadonlyArray<PriceObservation>;
  /**
   * Oldest retained observation for this row's pool. Horizons targeting at/
   * before it are UNKNOWN (their print was discarded by the history limit).
   */
  readonly observationFloorMs?: number | undefined;
}

interface MarkoutStats {
  readonly count: number;
  readonly meanPct: number | null;
  readonly standardErrorPct: number | null;
  readonly minPct: number | null;
  readonly maxPct: number | null;
  /** Share of measured rows with a positive markout, percent. */
  readonly winRatePct: number | null;
}

interface CohortHorizonSummary {
  readonly key: MarkoutHorizonKey;
  readonly horizonMs: number;
  readonly stats: MarkoutStats;
}

export interface CohortMarkoutSummary {
  readonly cohort: string;
  readonly horizons: ReadonlyArray<CohortHorizonSummary>;
}

const EMPTY_STATS: MarkoutStats = {
  count: 0,
  meanPct: null,
  standardErrorPct: null,
  minPct: null,
  maxPct: null,
  winRatePct: null,
};

function summarizeValues(values: ReadonlyArray<number>): MarkoutStats {
  if (values.length === 0) return EMPTY_STATS;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const wins = values.filter((value) => value > 0).length;
  const variance =
    values.length > 1
      ? values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)
      : null;
  return {
    count: values.length,
    meanPct: mean,
    standardErrorPct:
      variance !== null && variance >= 0 ? Math.sqrt(variance) / Math.sqrt(values.length) : null,
    minPct: min,
    maxPct: max,
    winRatePct: (wins / values.length) * 100,
  };
}

/**
 * Summarize markouts per cohort and horizon. Cohorts are sorted for stable
 * output; a cohort/horizon with zero measurements reports count 0 and null
 * statistics (no fabricated mean).
 */
export function summarizeMarkoutsByCohort(
  rows: ReadonlyArray<MarkoutRow>,
  horizons: ReadonlyArray<{
    readonly key: MarkoutHorizonKey;
    readonly horizonMs: number;
  }> = MARKOUT_HORIZONS,
): ReadonlyArray<CohortMarkoutSummary> {
  const byCohort = new Map<string, MarkoutRow[]>();
  for (const row of rows) {
    const bucket = byCohort.get(row.cohort);
    if (bucket === undefined) byCohort.set(row.cohort, [row]);
    else bucket.push(row);
  }
  return [...byCohort.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([cohort, cohortRows]) => ({
      cohort,
      horizons: horizons.map((horizon) => ({
        key: horizon.key,
        horizonMs: horizon.horizonMs,
        stats: summarizeValues(
          cohortRows.flatMap((row) => {
            const markout = computeHorizonMarkout(
              row,
              row.observations,
              horizon.horizonMs,
              row.observationFloorMs,
            );
            return markout.markoutPct === null ? [] : [markout.markoutPct];
          }),
        ),
      })),
    }));
}

// ─── Meteora dynamic-fee regime (variable-only, R28) ─────────────────────────

interface DynamicFeePctInput {
  /** Data API `dynamic_fee_pct` — ALREADY variable-fee-only. */
  readonly dynamicFeePct: number | null | undefined;
  /** Data API `pool_config.base_fee_pct`. */
  readonly baseFeePct: number | null | undefined;
}

/**
 * Variable-fee load: `dynamicFeePct / baseFeePct`.
 *
 * R28: the Data API's `dynamic_fee_pct` is the VARIABLE component only, so the
 * base fee is the denominator, never something to subtract. The old
 * `(dynamic − base) / base` reading drove healthy pools negative. Null when
 * either input is missing or the base is non-positive.
 */
export function computeDynamicFeeVolRatio(input: DynamicFeePctInput): number | null {
  const dynamic = input.dynamicFeePct;
  const base = input.baseFeePct;
  if (dynamic === null || dynamic === undefined || !Number.isFinite(dynamic) || dynamic < 0) {
    return null;
  }
  if (base === null || base === undefined || !Number.isFinite(base) || base <= 0) return null;
  return dynamic / base;
}

/** Empirical percentile rank (0..100) of `value` within `history`, or null. */
export function selfPercentileRank(value: number, history: ReadonlyArray<number>): number | null {
  const usable = history.filter((sample) => Number.isFinite(sample));
  if (!Number.isFinite(value) || usable.length === 0) return null;
  const atOrBelow = usable.filter((sample) => sample <= value).length;
  return (atOrBelow / usable.length) * 100;
}

function historyPercentile(history: ReadonlyArray<number>, percentile: number): number | null {
  const usable = history.filter((sample) => Number.isFinite(sample)).sort((a, b) => a - b);
  if (usable.length === 0) return null;
  const position = (Math.min(100, Math.max(0, percentile)) / 100) * (usable.length - 1);
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const lower = usable[lowerIndex] ?? 0;
  const upper = usable[upperIndex] ?? lower;
  return lower + (upper - lower) * (position - lowerIndex);
}

export interface BurstDamperConfig {
  /** History percentile above which a print is a burst (default 95). */
  readonly percentile?: number;
  /** Minimum history samples before damping engages (default 8). */
  readonly minHistory?: number;
}

export interface BurstDamperResult {
  readonly ratio: number;
  readonly dampedRatio: number;
  readonly burst: boolean;
  readonly percentileRankPct: number | null;
  readonly historyPercentile: number | null;
}

/**
 * Self-percentile burst damper: a volatile-fee ratio above its own historical
 * p95 is a transient burst, not a durable regime, so the value used for entry
 * economics is capped at that percentile. With too little history the current
 * ratio passes through unchanged (cannot prove a burst).
 */
export function dampBurstVolRatio(
  ratio: number,
  history: ReadonlyArray<number>,
  config: BurstDamperConfig = {},
): BurstDamperResult {
  const percentile = config.percentile ?? 95;
  const minHistory = Math.max(1, Math.floor(config.minHistory ?? 8));
  const usableHistory = history.filter((sample) => Number.isFinite(sample) && sample >= 0);
  const rank = selfPercentileRank(ratio, usableHistory);
  if (usableHistory.length < minHistory) {
    return {
      ratio,
      dampedRatio: ratio,
      burst: false,
      percentileRankPct: rank,
      historyPercentile: null,
    };
  }
  const threshold = historyPercentile(usableHistory, percentile);
  if (threshold === null) {
    return {
      ratio,
      dampedRatio: ratio,
      burst: false,
      percentileRankPct: rank,
      historyPercentile: null,
    };
  }
  const burst = ratio > threshold && threshold >= 0;
  return {
    ratio,
    dampedRatio: burst ? threshold : ratio,
    burst,
    percentileRankPct: rank,
    historyPercentile: threshold,
  };
}

export interface FeeDeathConfig {
  /** Ratio below which a tick counts as fee-dead (default 0.05). */
  readonly ratioFloor?: number;
  /** Consecutive fee-dead ticks required (default 3). */
  readonly confirmationTicks?: number;
}

export interface FeeDeathResult {
  readonly feeDeath: boolean;
  readonly consecutiveTicks: number;
  readonly reason: string;
}

/**
 * Fee-death signal from a ratio series (oldest → newest). Counts the trailing
 * run of finite ratios below the floor; a missing/non-finite sample breaks the
 * run (unknown is not death).
 */
export function detectFeeDeath(
  ratios: ReadonlyArray<number | null>,
  config: FeeDeathConfig = {},
): FeeDeathResult {
  const floor = config.ratioFloor ?? 0.05;
  const required = Math.max(1, Math.floor(config.confirmationTicks ?? 3));
  let consecutive = 0;
  for (let index = ratios.length - 1; index >= 0; index -= 1) {
    if (!isFeeDeadRatio(ratios[index], floor)) break;
    consecutive += 1;
    if (consecutive >= required) break;
  }
  const feeDeath = consecutive >= required;
  return {
    feeDeath,
    consecutiveTicks: consecutive,
    reason: feeDeath
      ? `dynamic-fee ratio below ${floor} for ${consecutive} consecutive tick(s)`
      : `fee ratio alive (${consecutive}/${required} below ${floor})`,
  };
}

function isFeeDeadRatio(ratio: number | null | undefined, floor: number): boolean {
  if (ratio === null || ratio === undefined) return false;
  if (!Number.isFinite(ratio) || ratio < 0) return false;
  return ratio < floor;
}

// ─── Trailing stop arming ────────────────────────────────────────────────────

// ─── Converted-above-range detection ─────────────────────────────────────────

interface ConvertedAboveRangeInput {
  readonly currentPrice: number;
  readonly upperPrice: number;
  /** USD value of the base (token X) leg now. */
  readonly baseLegUsd: number;
  /** USD value of the quote (token Y) leg now. */
  readonly quoteLegUsd: number;
  /** Max base share still considered "fully converted" (percent, default 1). */
  readonly baseShareTolerancePct?: number;
}

interface ConvertedAboveRangeVerdict {
  readonly aboveRange: boolean;
  readonly fullyConverted: boolean;
  readonly quoteSharePct: number | null;
  readonly reason: string;
}

interface ConvertedLegValues {
  readonly baseUsd: number;
  readonly quoteUsd: number;
  readonly totalUsd: number;
}

function saneLegValue(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function convertedLegValues(input: ConvertedAboveRangeInput): ConvertedLegValues | null {
  if (!saneLegValue(input.baseLegUsd) || !saneLegValue(input.quoteLegUsd)) return null;
  const totalUsd = input.baseLegUsd + input.quoteLegUsd;
  if (totalUsd <= 0) return null;
  return { baseUsd: input.baseLegUsd, quoteUsd: input.quoteLegUsd, totalUsd };
}

function convertedReason(
  aboveRange: boolean,
  fullyConverted: boolean,
  baseSharePct: number,
): string {
  if (!fullyConverted) return `base leg still ${baseSharePct.toFixed(2)}%`;
  return aboveRange
    ? "fully converted to quote above range"
    : "fully converted to quote, but still inside range";
}

/** Detail verdict behind `isConvertedQuoteAboveRange`. */
function convertedQuoteAboveRangeVerdict(
  input: ConvertedAboveRangeInput,
): ConvertedAboveRangeVerdict {
  if (!positivePrice(input.currentPrice) || !positivePrice(input.upperPrice)) {
    return {
      aboveRange: false,
      fullyConverted: false,
      quoteSharePct: null,
      reason: "unknown price",
    };
  }
  const legs = convertedLegValues(input);
  if (legs === null) {
    return {
      aboveRange: input.currentPrice >= input.upperPrice,
      fullyConverted: false,
      quoteSharePct: null,
      reason: "unknown leg values",
    };
  }
  const baseSharePct = (legs.baseUsd / legs.totalUsd) * 100;
  const tolerance = Math.max(0, input.baseShareTolerancePct ?? 1);
  const aboveRange = input.currentPrice >= input.upperPrice;
  const fullyConverted = baseSharePct <= tolerance;
  return {
    aboveRange,
    fullyConverted,
    quoteSharePct: (legs.quoteUsd / legs.totalUsd) * 100,
    reason: convertedReason(aboveRange, fullyConverted, baseSharePct),
  };
}

/**
 * True only when price is at/above the range top AND the position holds
 * essentially no base token: the position is a pure quote leg, so fee accrual
 * has stopped and only quote exposure remains.
 */
export function isConvertedQuoteAboveRange(input: ConvertedAboveRangeInput): boolean {
  const verdict = convertedQuoteAboveRangeVerdict(input);
  return verdict.aboveRange && verdict.fullyConverted;
}

// ─── Position PnL by denomination (USD | SOL) ────────────────────────────────
