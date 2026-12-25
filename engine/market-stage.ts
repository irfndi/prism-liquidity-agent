/**
 * Pure deterministic market-stage classifier (Issue #574 Slice 1).
 *
 * Observation / zero authority: this module never gates ENTER/EXIT, never
 * sizes or rotates a position, and never reads IO. Callers assemble the
 * pre-fetched inputs below; every missing or non-finite input is reported as
 * `known: false` and can never fabricate a stage.
 *
 * Stage precedence (highest first):
 *   crash -> reversal -> thin -> growth -> unknown
 *
 * - crash: confirmed by an explicit multi-day drawdown >= 15% or price-vs-ATR
 *   drawdown >= 3 ATR multiples (optional inputs; known only when supplied
 *   finite and in range).
 * - reversal: confirmed herding (the same `herdingBlocksEntry` rule from
 *   `engine/regime-gate.ts`: edgeDensity >= 0.8 or meanCorrelation >= 0.6) or
 *   a confirmed SOL/USD downtrend (last-3-day SMA at least 3% below the
 *   last-7-day SMA).
 * - thin: sustained low measured (datapi-only) aggregate fee altitude —
 *   current fees24h/TVL <= 0.5x its trailing baseline for at least 2
 *   consecutive observations. Modeled/heuristic fees never qualify.
 * - growth: confirmed SOL/USD uptrend (last-3-day SMA at least 3% above the
 *   last-7-day SMA) plus healthy measured fee altitude (>= 1.0x baseline).
 * - unknown: no rule confirmed, or the signals required by a rule were
 *   unavailable/non-finite. Flat SOL trend with healthy fees is unknown, not
 *   growth: a stage must be positively confirmed.
 *
 * Unknown assessments never imply a stage (fail-open / no opinion). Every
 * caller relies on the explicit `known` flags, never on a guessed default.
 */

import type { GeckoOhlcvBar } from "./gecko-ohlcv-service.js";
import { herdingBlocksEntry } from "./regime-gate.js";

export type MarketStage = "growth" | "reversal" | "crash" | "thin" | "unknown";

/**
 * SOL/USD daily series input: either oldest-first closes (numbers) or OHLCV
 * bars whose closes are sorted ascending by `timestampSec` internally (the
 * GeckoTerminal bars from `engine/gecko-ohlcv-service.ts` may arrive
 * newest-first).
 */
export type SolUsdDailySeriesEntry = number | Pick<GeckoOhlcvBar, "timestampSec" | "close">;

/** Compatibility alias: the assessment returned by `assessHerding`. */
export type MarketHerdingAssessment = Parameters<typeof herdingBlocksEntry>[0];

export interface MarketFeeAltitudeInput {
  /**
   * Must be `true`: only measured datapi aggregates count. Modeled
   * (DexScreener/Gecko) and heuristic fees are never a measured fee altitude
   * and resolve to `known.feeAltitude: false`.
   */
  readonly measured: boolean;
  /** Latest aggregate fees24h / TVL ratio across the measured scan set. */
  readonly currentFeeTvlRatio?: number | null | undefined;
  /** Trailing baseline of the same aggregate measured fees24h / TVL ratio. */
  readonly baselineFeeTvlRatio?: number | null | undefined;
  /**
   * Consecutive trailing observations (including the current one) at or below
   * the thin band (`<= 0.5x` baseline). Thin requires at least 2; absent or
   * invalid values never confirm thin.
   */
  readonly sustainedLowObservations?: number | null | undefined;
}

export interface MarketCrashInput {
  /** Multi-day drawdown from a recent high, in percent (0..100). */
  readonly multiDayDrawdownPct?: number | null | undefined;
  /** Price drawdown below the reference in ATR multiples (>= 0). */
  readonly priceVsAtrDrawdown?: number | null | undefined;
}

export interface MarketStageInput {
  /** SOL/USD daily closes (oldest-first) or OHLCV bars (any order). */
  readonly solUsdDailySeries?: ReadonlyArray<SolUsdDailySeriesEntry> | null | undefined;
  /** Measured datapi aggregate fee altitude vs its trailing baseline. */
  readonly feeAltitude?: MarketFeeAltitudeInput | null | undefined;
  /** Cross-pool herding assessment from `assessHerding` in `regime-gate.ts`. */
  readonly herding?: MarketHerdingAssessment | null | undefined;
  /** Optional price-vs-ATR / multi-day drawdown crash inputs. */
  readonly crash?: MarketCrashInput | null | undefined;
}

export interface MarketStageKnownFlags {
  readonly solTrend: boolean;
  readonly feeAltitude: boolean;
  readonly herding: boolean;
  readonly crash: boolean;
}

export interface MarketStageResult {
  readonly stage: MarketStage;
  readonly known: MarketStageKnownFlags;
  readonly reasons: readonly string[];
}

const MIN_SOL_TREND_CLOSES = 7;
const SOL_SHORT_MA_BARS = 3;
const SOL_LONG_MA_BARS = 7;
const SOL_TREND_SPREAD_THRESHOLD = 0.03;

const THIN_FEE_ALTITUDE_MAX_RATIO = 0.5;
const THIN_MIN_SUSTAINED_OBSERVATIONS = 2;
const HEALTHY_FEE_ALTITUDE_MIN_RATIO = 1;

const CRASH_DRAWDOWN_PCT_THRESHOLD = 15;
const CRASH_ATR_MULTIPLE_THRESHOLD = 3;

type SolTrend = "up" | "down" | "flat";

interface SolTrendState {
  readonly trend: SolTrend;
  readonly spreadPct: number;
}

interface FeeAltitudeState {
  readonly known: boolean;
  readonly thinConfirmed: boolean;
  readonly healthy: boolean;
  readonly ratio: number | null;
  readonly sustainedLowObservations: number | null;
  readonly measured: boolean;
}

interface HerdingState {
  readonly known: boolean;
  readonly high: boolean;
  readonly edgeDensity: number | null;
  readonly meanCorrelation: number | null;
}

interface CrashState {
  readonly known: boolean;
  readonly confirmed: boolean;
  readonly drawdownPct: number | null;
  readonly atrMultiple: number | null;
}

function fixed2(value: number): string {
  return value.toFixed(2);
}

function signedFixed2(value: number): string {
  const text = value.toFixed(2);
  return value > 0 ? `+${text}` : text;
}

function finitePositive(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
}

function isDailyCloseNumber(entry: SolUsdDailySeriesEntry): entry is number {
  return Object.prototype.toString.call(entry) === "[object Number]";
}

function isDailyBarEntry(
  entry: SolUsdDailySeriesEntry,
): entry is Pick<GeckoOhlcvBar, "timestampSec" | "close"> {
  return Object.prototype.toString.call(entry) === "[object Object]";
}

function readBarEntry(
  entry: SolUsdDailySeriesEntry,
): { readonly timestampSec: number; readonly close: number } | null {
  if (!isDailyBarEntry(entry)) return null;
  const { timestampSec, close } = entry;
  if (!Number.isFinite(timestampSec) || !Number.isFinite(close) || close <= 0) return null;
  return { timestampSec, close };
}

function resolveClosesFromNumbers(series: ReadonlyArray<SolUsdDailySeriesEntry>): number[] | null {
  const closes: number[] = [];
  for (const entry of series) {
    if (!isDailyCloseNumber(entry) || !Number.isFinite(entry) || entry <= 0) return null;
    closes.push(entry);
  }
  return closes;
}

function resolveClosesFromBars(series: ReadonlyArray<SolUsdDailySeriesEntry>): number[] | null {
  const bars: Array<{ readonly timestampSec: number; readonly close: number }> = [];
  for (const entry of series) {
    const bar = readBarEntry(entry);
    if (bar === null) return null;
    bars.push(bar);
  }
  bars.sort((a, b) => a.timestampSec - b.timestampSec);
  for (let index = 1; index < bars.length; index += 1) {
    const previous = bars[index - 1]!;
    const current = bars[index]!;
    if (current.timestampSec === previous.timestampSec) return null;
  }
  return bars.map((bar) => bar.close);
}

/** Normalize the SOL input to ascending closes; null when anything is invalid. */
function resolveSolCloses(
  series: ReadonlyArray<SolUsdDailySeriesEntry> | null | undefined,
): number[] | null {
  if (series == null || series.length === 0) return null;
  const first = series[0];
  if (first === undefined) return null;
  return isDailyCloseNumber(first)
    ? resolveClosesFromNumbers(series)
    : resolveClosesFromBars(series);
}

function meanLast(closes: ReadonlyArray<number>, window: number): number {
  let sum = 0;
  for (let index = closes.length - window; index < closes.length; index += 1) {
    sum += closes[index]!;
  }
  return sum / window;
}

/** SOL/USD trend from a validated ascending close series; null when unknown. */
function resolveSolTrend(closes: ReadonlyArray<number> | null): SolTrendState | null {
  if (closes === null || closes.length < MIN_SOL_TREND_CLOSES) return null;
  const shortAvg = meanLast(closes, SOL_SHORT_MA_BARS);
  const longAvg = meanLast(closes, SOL_LONG_MA_BARS);
  if (!Number.isFinite(shortAvg) || !Number.isFinite(longAvg) || longAvg <= 0) return null;
  const spread = (shortAvg - longAvg) / longAvg;
  if (!Number.isFinite(spread)) return null;
  const trend: SolTrend =
    spread >= SOL_TREND_SPREAD_THRESHOLD
      ? "up"
      : spread <= -SOL_TREND_SPREAD_THRESHOLD
        ? "down"
        : "flat";
  return { trend, spreadPct: spread * 100 };
}

function resolveFeeRatio(input: MarketFeeAltitudeInput): number | null {
  if (input.measured !== true) return null;
  const current = finiteNonNegative(input.currentFeeTvlRatio);
  const baseline = finitePositive(input.baselineFeeTvlRatio);
  if (current === null || baseline === null) return null;
  const ratio = current / baseline;
  return Number.isFinite(ratio) ? ratio : null;
}

function resolveSustainedObservations(value: number | null | undefined): number | null {
  if (value == null || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function resolveFeeAltitude(input: MarketFeeAltitudeInput | null | undefined): FeeAltitudeState {
  const measured = input?.measured === true;
  const ratio = input == null ? null : resolveFeeRatio(input);
  if (input == null || ratio === null) {
    return {
      known: false,
      thinConfirmed: false,
      healthy: false,
      ratio: null,
      sustainedLowObservations: null,
      measured,
    };
  }
  const sustained = resolveSustainedObservations(input.sustainedLowObservations);
  const thinConfirmed =
    ratio <= THIN_FEE_ALTITUDE_MAX_RATIO &&
    sustained !== null &&
    sustained >= THIN_MIN_SUSTAINED_OBSERVATIONS;
  const healthy = ratio >= HEALTHY_FEE_ALTITUDE_MIN_RATIO;
  return {
    known: true,
    thinConfirmed,
    healthy,
    ratio,
    sustainedLowObservations: sustained,
    measured,
  };
}

function validHerdingPairCount(pairCount: number): boolean {
  return Number.isInteger(pairCount) && pairCount >= 1;
}

const HERDING_CORRELATION_ROUNDOFF_TOLERANCE = 1e-12;

/** Accept [-1, 1] and clamp tiny floating-point excursions; reject material ones. */
function normalizeHerdingCorrelation(meanCorrelation: number): number | null {
  if (!Number.isFinite(meanCorrelation)) return null;
  if (meanCorrelation >= -1 && meanCorrelation <= 1) return meanCorrelation;
  if (Math.abs(meanCorrelation) <= 1 + HERDING_CORRELATION_ROUNDOFF_TOLERANCE) {
    return Math.max(-1, Math.min(1, meanCorrelation));
  }
  return null;
}

function validHerdingEdgeDensity(edgeDensity: number): boolean {
  return Number.isFinite(edgeDensity) && edgeDensity >= 0 && edgeDensity <= 1;
}

function resolveHerding(input: MarketHerdingAssessment | null | undefined): HerdingState {
  const unknown: HerdingState = {
    known: false,
    high: false,
    edgeDensity: null,
    meanCorrelation: null,
  };
  if (input == null) return unknown;
  if (input.known !== true) return unknown;
  if (!validHerdingPairCount(input.pairCount)) return unknown;
  const meanCorrelation = normalizeHerdingCorrelation(input.meanCorrelation);
  if (meanCorrelation === null) return unknown;
  if (!validHerdingEdgeDensity(input.edgeDensity)) return unknown;
  return {
    known: true,
    high: herdingBlocksEntry({ ...input, meanCorrelation }),
    edgeDensity: input.edgeDensity,
    meanCorrelation,
  };
}

function validDrawdownPct(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return value;
}

function resolveCrash(input: MarketCrashInput | null | undefined): CrashState {
  const drawdownPct = validDrawdownPct(input?.multiDayDrawdownPct);
  const atrMultiple = finiteNonNegative(input?.priceVsAtrDrawdown);
  const drawdownBreach = drawdownPct !== null && drawdownPct >= CRASH_DRAWDOWN_PCT_THRESHOLD;
  const atrBreach = atrMultiple !== null && atrMultiple >= CRASH_ATR_MULTIPLE_THRESHOLD;
  return {
    known: drawdownPct !== null || atrMultiple !== null,
    confirmed: drawdownBreach || atrBreach,
    drawdownPct,
    atrMultiple,
  };
}

function solReason(state: SolTrendState | null): string {
  if (state === null) {
    return "solTrend: unknown (need >=7 finite positive daily closes; series unavailable or invalid)";
  }
  return `solTrend: ${state.trend} (3d/7d MA spread ${signedFixed2(state.spreadPct)}%)`;
}

function feeReason(
  state: FeeAltitudeState,
  input: MarketFeeAltitudeInput | null | undefined,
): string {
  if (!state.known) {
    if (input == null) return "feeAltitude: unknown (no datapi aggregate fee altitude supplied)";
    if (!state.measured) return "feeAltitude: unknown (unmeasured source; datapi-only)";
    return "feeAltitude: unknown (current or baseline fee/TVL non-finite/invalid)";
  }
  const ratio = state.ratio ?? 0;
  const status = state.thinConfirmed
    ? "thin confirmed (<= 0.50x baseline for >= 2 observations)"
    : state.healthy
      ? "healthy (>= 1.00x baseline)"
      : ratio <= THIN_FEE_ALTITUDE_MAX_RATIO
        ? "low but sustained-low observations unavailable or < 2"
        : "neutral (0.50x < ratio < 1.00x)";
  return `feeAltitude: ratio=${fixed2(ratio)}x baseline; ${status}`;
}

function herdingReason(state: HerdingState): string {
  if (!state.known || state.edgeDensity === null || state.meanCorrelation === null) {
    return "herding: unknown (assessment missing, known=false, or non-finite/out-of-range)";
  }
  const verdict = state.high ? "high" : "calm";
  return `herding: ${verdict} (edgeDensity=${fixed2(state.edgeDensity)} meanCorrelation=${fixed2(state.meanCorrelation)})`;
}

function crashReason(state: CrashState): string {
  if (!state.known) {
    return "crash: unknown (no finite valid drawdown/ATR input)";
  }
  const parts: string[] = [];
  if (state.drawdownPct !== null) {
    const relation = state.drawdownPct >= CRASH_DRAWDOWN_PCT_THRESHOLD ? ">=" : "<";
    parts.push(
      `multiDayDrawdownPct=${fixed2(state.drawdownPct)} ${relation} ${CRASH_DRAWDOWN_PCT_THRESHOLD}`,
    );
  }
  if (state.atrMultiple !== null) {
    const relation = state.atrMultiple >= CRASH_ATR_MULTIPLE_THRESHOLD ? ">=" : "<";
    parts.push(
      `priceVsAtrDrawdown=${fixed2(state.atrMultiple)} ${relation} ${CRASH_ATR_MULTIPLE_THRESHOLD}`,
    );
  }
  return `crash: ${state.confirmed ? "confirmed" : "not confirmed"} (${parts.join(", ")})`;
}

function stageDecisionReason(stage: MarketStage, solDown: boolean, herdingHigh: boolean): string {
  if (stage === "crash") return "stage=crash: confirmed crash takes highest precedence";
  if (stage === "reversal") {
    const triggers: string[] = [];
    if (herdingHigh) triggers.push("herding high");
    if (solDown) triggers.push("SOL downtrend");
    return `stage=reversal: confirmed ${triggers.join(" + ")}`;
  }
  if (stage === "thin") return "stage=thin: sustained low measured fee altitude";
  if (stage === "growth") {
    return "stage=growth: confirmed SOL uptrend + healthy measured fee altitude";
  }
  return "stage=unknown: no stage rule confirmed";
}

function resolveStage(
  crashConfirmed: boolean,
  reversalConfirmed: boolean,
  thinConfirmed: boolean,
  growthConfirmed: boolean,
): MarketStage {
  if (crashConfirmed) return "crash";
  if (reversalConfirmed) return "reversal";
  if (thinConfirmed) return "thin";
  if (growthConfirmed) return "growth";
  return "unknown";
}

/**
 * Classify the current market stage from pre-fetched, already-measured inputs.
 *
 * Pure, deterministic, zero-IO: same input always yields the same output and
 * inputs are never mutated. Unknown/non-finite signals resolve to
 * `known: false` and never imply a stage; classification requires positively
 * confirmed signals for the chosen stage.
 */
export function classifyMarketStage(input: MarketStageInput | null = {}): MarketStageResult {
  const source: MarketStageInput = input ?? {};
  const solTrend = resolveSolTrend(resolveSolCloses(source.solUsdDailySeries));
  const feeAltitude = resolveFeeAltitude(source.feeAltitude);
  const herding = resolveHerding(source.herding);
  const crash = resolveCrash(source.crash);

  const solDown = solTrend?.trend === "down";
  const solUp = solTrend?.trend === "up";
  const reversalConfirmed = herding.high || solDown;
  const growthConfirmed = solUp && feeAltitude.healthy;
  const stage = resolveStage(
    crash.confirmed,
    reversalConfirmed,
    feeAltitude.thinConfirmed,
    growthConfirmed,
  );

  const reasons: readonly string[] = [
    stageDecisionReason(stage, solDown, herding.high),
    solReason(solTrend),
    feeReason(feeAltitude, source.feeAltitude),
    herdingReason(herding),
    crashReason(crash),
  ];

  return {
    stage,
    known: {
      solTrend: solTrend !== null,
      feeAltitude: feeAltitude.known,
      herding: herding.known,
      crash: crash.known,
    },
    reasons,
  };
}
