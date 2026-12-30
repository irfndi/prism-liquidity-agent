/**
 * Market-stage shadow telemetry state (Issue #574 Slice 2).
 *
 * Pure serialization/aggregation helpers for the once-per-cycle classifier
 * wiring, persisted as bounded JSON rings in the existing `metadata` table
 * (no SQLite migration):
 *
 *   - `market_stage_history`       bounded stage history (newest-first)
 *   - `market_stage_sol_daily`     bounded UTC-day SOL/USD close ring
 *   - `market_stage_fee_altitude`  bounded measured datapi fee-altitude state
 *                                  (daily high-water baseline + recent streak)
 *
 * Everything here is deterministic and fail-open: malformed metadata parses to
 * empty state and missing/non-finite measurements stay unknown. The classifier
 * itself (`engine/market-stage.ts`) has zero authority; this module only
 * records and aggregates.
 */

import * as Schema from "effect/Schema";
import type { MarketStage, MarketStageKnownFlags, MarketStageResult } from "./market-stage.js";

export const MARKET_STAGE_HISTORY_METADATA_KEY = "market_stage_history";
export const MARKET_STAGE_SOL_DAILY_METADATA_KEY = "market_stage_sol_daily";
export const MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY = "market_stage_fee_altitude";

/** Sentinel audit pool for the once-per-cycle `[market-stage]` row. */
export const MARKET_STAGE_AUDIT_POOL = "__market-stage__";

const MARKET_STAGE_HISTORY_LIMIT = 48;
const MARKET_STAGE_STATUS_HISTORY_LIMIT = 12;
const MARKET_STAGE_SOL_DAILY_LIMIT = 14;
export const MARKET_STAGE_SOL_BACKFILL_MIN_DAYS = 7;
const MARKET_STAGE_WARM_START_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MARKET_STAGE_FEE_DAILY_LIMIT = 30;
const MARKET_STAGE_FEE_RECENT_LIMIT = 8;

const MarketStageSchema = Schema.Literals(["growth", "reversal", "crash", "thin", "unknown"]);

const MarketStageKnownFlagsSchema = Schema.Struct({
  solTrend: Schema.Boolean,
  feeAltitude: Schema.Boolean,
  herding: Schema.Boolean,
  crash: Schema.Boolean,
});

const MarketStageHistoryEntrySchema = Schema.Struct({
  at: Schema.Number,
  cycleId: Schema.String,
  stage: MarketStageSchema,
  known: MarketStageKnownFlagsSchema,
  reasons: Schema.Array(Schema.String),
});

const MarketStageHistoryJsonSchema = Schema.fromJsonString(
  Schema.Array(MarketStageHistoryEntrySchema),
);

const SolDailyPointSchema = Schema.Struct({
  day: Schema.String,
  close: Schema.Number,
});

const SolDailyRingJsonSchema = Schema.fromJsonString(Schema.Array(SolDailyPointSchema));

const FeeDailyPointSchema = Schema.Struct({
  day: Schema.String,
  ratio: Schema.Number,
});

const FeeRecentPointSchema = Schema.Struct({
  at: Schema.Number,
  ratio: Schema.Number,
});

const FeeAltitudeStateJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    daily: Schema.Array(FeeDailyPointSchema),
    recent: Schema.Array(FeeRecentPointSchema),
  }),
);

export interface MarketStageHistoryEntry {
  readonly at: number;
  readonly cycleId: string;
  readonly stage: MarketStage;
  readonly known: MarketStageKnownFlags;
  readonly reasons: readonly string[];
}

export interface MarketStageStatusView {
  readonly stage: MarketStage;
  readonly known: MarketStageKnownFlags;
  readonly reasons: readonly string[];
  readonly updatedAt: number;
  readonly cycleId: string;
  readonly history: ReadonlyArray<MarketStageHistoryEntry>;
}

export interface MarketStageSolDailyPoint {
  readonly day: string;
  readonly close: number;
}

interface MarketStageFeeDailyPoint {
  readonly day: string;
  readonly ratio: number;
}

interface MarketStageFeeRecentPoint {
  readonly at: number;
  readonly ratio: number;
}

export interface MarketStageFeeAltitudeState {
  readonly daily: ReadonlyArray<MarketStageFeeDailyPoint>;
  readonly recent: ReadonlyArray<MarketStageFeeRecentPoint>;
}

export interface MarketStageFeeAltitudeObservation {
  readonly input: {
    readonly measured: true;
    readonly currentFeeTvlRatio: number;
    readonly baselineFeeTvlRatio?: number | undefined;
    readonly sustainedLowObservations?: number | undefined;
  } | null;
  readonly state: MarketStageFeeAltitudeState;
}

export interface MeasuredFeeTvlObservation {
  readonly measured: boolean;
  readonly feeAprPct: number;
  readonly tvlUsd: number;
}

const EMPTY_FEE_ALTITUDE_STATE: MarketStageFeeAltitudeState = { daily: [], recent: [] };

function isFiniteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/** Parse the persisted history ring (newest-first); malformed rows are dropped. */
export function parseMarketStageHistory(raw: string | null): MarketStageHistoryEntry[] {
  if (raw === null || raw.length === 0) return [];
  try {
    const decoded = Schema.decodeUnknownSync(MarketStageHistoryJsonSchema)(raw);
    const entries: MarketStageHistoryEntry[] = [];
    for (const entry of decoded) {
      if (
        !isFiniteNonNegative(entry.at) ||
        entry.cycleId.length === 0 ||
        entry.reasons.some((reason) => reason.length === 0)
      ) {
        continue;
      }
      entries.push(entry);
      if (entries.length >= MARKET_STAGE_HISTORY_LIMIT) break;
    }
    return entries;
  } catch {
    return [];
  }
}

export function serializeMarketStageHistory(
  entries: ReadonlyArray<MarketStageHistoryEntry>,
): string {
  return JSON.stringify(entries.slice(0, MARKET_STAGE_HISTORY_LIMIT));
}

/** Prepend a new entry, keeping the newest `MARKET_STAGE_HISTORY_LIMIT` rows. */
export function appendMarketStageHistory(
  history: ReadonlyArray<MarketStageHistoryEntry>,
  entry: MarketStageHistoryEntry,
): MarketStageHistoryEntry[] {
  return [entry, ...history].slice(0, MARKET_STAGE_HISTORY_LIMIT);
}

/** Project the newest persisted entry as the additive status/report view. */
export function readMarketStageStatus(raw: string | null): MarketStageStatusView | null {
  const entries = parseMarketStageHistory(raw);
  const current = entries[0];
  if (current === undefined) return null;
  return {
    stage: current.stage,
    known: current.known,
    reasons: current.reasons,
    updatedAt: current.at,
    cycleId: current.cycleId,
    history: entries.slice(0, MARKET_STAGE_STATUS_HISTORY_LIMIT),
  };
}

/** Human-readable status/report lines (empty when no stage has been recorded). */
export function formatMarketStageStatusLines(
  view: MarketStageStatusView | null,
  indent = "  ",
): string[] {
  if (view === null) return [];
  const known = view.known;
  const knownText = `solTrend=${known.solTrend} feeAltitude=${known.feeAltitude} herding=${known.herding} crash=${known.crash}`;
  const lines = [`${indent}Market stage: ${view.stage} (known ${knownText})`];
  if (view.reasons.length > 0) {
    lines.push(`${indent}  reasons: ${view.reasons.join(" | ")}`);
  }
  if (view.history.length > 0) {
    const recent = view.history
      .slice(0, 6)
      .map((entry) => `${new Date(entry.at).toISOString()} ${entry.stage}`)
      .join(", ");
    lines.push(`${indent}  recent: ${recent}`);
  }
  return lines;
}

function validSolDailyPoints(
  points: ReadonlyArray<MarketStageSolDailyPoint>,
): MarketStageSolDailyPoint[] {
  const byDay = new Map<string, number>();
  for (const point of points) {
    if (point.day.length > 0 && isFinitePositive(point.close)) byDay.set(point.day, point.close);
  }
  return [...byDay.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, close]) => ({ day, close }))
    .slice(-MARKET_STAGE_SOL_DAILY_LIMIT);
}

/** Parse the bounded UTC-day SOL/USD close ring (ascending day). */
export function parseSolDailyRing(raw: string | null): MarketStageSolDailyPoint[] {
  if (raw === null || raw.length === 0) return [];
  try {
    const decoded = Schema.decodeUnknownSync(SolDailyRingJsonSchema)(raw);
    return validSolDailyPoints(decoded);
  } catch {
    return [];
  }
}

export function serializeSolDailyRing(points: ReadonlyArray<MarketStageSolDailyPoint>): string {
  return JSON.stringify(points.slice(-MARKET_STAGE_SOL_DAILY_LIMIT));
}

/** Upsert one UTC-day close and keep the newest bounded days ascending. */
export function upsertSolDailyClose(
  points: ReadonlyArray<MarketStageSolDailyPoint>,
  day: string,
  close: number,
  limit = MARKET_STAGE_SOL_DAILY_LIMIT,
): MarketStageSolDailyPoint[] {
  if (day.length === 0 || !isFinitePositive(close)) return [...points];
  const merged = validSolDailyPoints([...points, { day, close }]);
  return merged.slice(-Math.max(1, limit));
}

/** Ascending daily closes for the classifier's SOL/USD trend rule. */
export function solDailySeriesFromRing(points: ReadonlyArray<MarketStageSolDailyPoint>): number[] {
  return points.filter((point) => isFinitePositive(point.close)).map((point) => point.close);
}

/**
 * Cold-start SOL daily backfill: when the persisted ring holds fewer than 7
 * distinct UTC days, fill strictly prior UTC days from already-measured ledger
 * SOL/USD closes (never synthetic/interpolated). Existing ring entries always
 * win; future/today days and non-positive closes are ignored.
 */
export function backfillSolDailyRing(
  ring: ReadonlyArray<MarketStageSolDailyPoint>,
  measured: ReadonlyArray<MarketStageSolDailyPoint>,
  todayDayKey: string,
): MarketStageSolDailyPoint[] {
  const existing = validSolDailyPoints(ring);
  if (existing.length >= MARKET_STAGE_SOL_BACKFILL_MIN_DAYS) return existing;
  const todayMs = Date.parse(`${todayDayKey}T00:00:00.000Z`);
  if (!Number.isFinite(todayMs)) return existing;
  const earliestDayKey = utcDayKey(
    todayMs - (MARKET_STAGE_SOL_DAILY_LIMIT - 1) * 24 * 60 * 60 * 1000,
  );
  const existingDays = new Set(existing.map((point) => point.day));
  const additions = validSolDailyPoints(measured).filter(
    (point) =>
      point.day >= earliestDayKey && point.day < todayDayKey && !existingDays.has(point.day),
  );
  return validSolDailyPoints([...existing, ...additions]);
}

/**
 * Carry over the last persisted non-unknown stage when a cold-start cycle has
 * no fee-altitude or herding inputs yet (scan hydration pending). Returns null
 * when there is nothing fresh and non-unknown to carry.
 */
export function resolveMarketStageWarmStart(
  history: ReadonlyArray<MarketStageHistoryEntry>,
  nowMs: number,
): MarketStageResult | null {
  const previous = history[0];
  if (previous === undefined || previous.stage === "unknown") return null;
  if (!Number.isFinite(previous.at) || nowMs < previous.at) return null;
  if (nowMs - previous.at > MARKET_STAGE_WARM_START_MAX_AGE_MS) return null;
  const carriedReason = `stage=${previous.stage}: warm-start carried over persisted stage until scan hydration completes`;
  const reasons =
    previous.reasons.length === 0 ? [carriedReason] : [carriedReason, ...previous.reasons.slice(1)];
  return { stage: previous.stage, known: previous.known, reasons };
}

/**
 * Optional crash input derived from the bounded SOL daily ring: drawdown from
 * the ring's highest close to the latest close, in percent. Null with fewer
 * than two valid points (never fabricated).
 */
export function deriveCrashInputFromSolRing(
  points: ReadonlyArray<MarketStageSolDailyPoint>,
): { readonly multiDayDrawdownPct: number } | null {
  const valid = points.filter((point) => isFinitePositive(point.close));
  if (valid.length < 2) return null;
  let maxClose = 0;
  for (const point of valid) {
    if (point.close > maxClose) maxClose = point.close;
  }
  const latest = valid[valid.length - 1];
  if (latest === undefined || !(maxClose > 0)) return null;
  const drawdown = ((maxClose - latest.close) / maxClose) * 100;
  if (!Number.isFinite(drawdown) || drawdown < 0) return null;
  return { multiDayDrawdownPct: drawdown };
}

function validDailyPoints(
  points: ReadonlyArray<MarketStageFeeDailyPoint>,
): MarketStageFeeDailyPoint[] {
  return points
    .filter((point) => point.day.length > 0 && isFiniteNonNegative(point.ratio))
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-MARKET_STAGE_FEE_DAILY_LIMIT);
}

function validRecentPoints(
  points: ReadonlyArray<MarketStageFeeRecentPoint>,
): MarketStageFeeRecentPoint[] {
  return points
    .filter((point) => isFiniteNonNegative(point.at) && isFiniteNonNegative(point.ratio))
    .sort((a, b) => a.at - b.at)
    .slice(-MARKET_STAGE_FEE_RECENT_LIMIT);
}

/** Parse the bounded measured fee-altitude state; malformed rows are dropped. */
export function parseFeeAltitudeState(raw: string | null): MarketStageFeeAltitudeState {
  if (raw === null || raw.length === 0) return EMPTY_FEE_ALTITUDE_STATE;
  try {
    const decoded = Schema.decodeUnknownSync(FeeAltitudeStateJsonSchema)(raw);
    return {
      daily: validDailyPoints(decoded.daily),
      recent: validRecentPoints(decoded.recent),
    };
  } catch {
    return EMPTY_FEE_ALTITUDE_STATE;
  }
}

export function serializeFeeAltitudeState(state: MarketStageFeeAltitudeState): string {
  return JSON.stringify({
    daily: state.daily.slice(-MARKET_STAGE_FEE_DAILY_LIMIT),
    recent: state.recent.slice(-MARKET_STAGE_FEE_RECENT_LIMIT),
  });
}

/** UTC day key (YYYY-MM-DD) used by the SOL and fee rings. */
export function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function feeBaseline(state: MarketStageFeeAltitudeState): number | null {
  let baseline: number | null = null;
  for (const point of state.daily) {
    if (!isFinitePositive(point.ratio)) continue;
    if (baseline === null || point.ratio > baseline) baseline = point.ratio;
  }
  return baseline;
}

function trailingLowObservations(
  recent: ReadonlyArray<MarketStageFeeRecentPoint>,
  currentRatio: number,
  threshold: number,
): number {
  if (currentRatio > threshold) return 0;
  let count = 1;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const point = recent[index];
    if (point === undefined || point.ratio > threshold) break;
    count += 1;
  }
  return count;
}

function feeAltitudeInput(
  state: MarketStageFeeAltitudeState,
  currentRatio: number,
): MarketStageFeeAltitudeObservation["input"] {
  const baseline = feeBaseline(state);
  if (baseline === null) return { measured: true, currentFeeTvlRatio: currentRatio };
  return {
    measured: true,
    currentFeeTvlRatio: currentRatio,
    baselineFeeTvlRatio: baseline,
    sustainedLowObservations: trailingLowObservations(state.recent, currentRatio, 0.5 * baseline),
  };
}

function nextFeeAltitudeState(
  state: MarketStageFeeAltitudeState,
  currentRatio: number,
  nowMs: number,
): MarketStageFeeAltitudeState {
  const day = utcDayKey(nowMs);
  const existingDay = state.daily.find((point) => point.day === day);
  const daily = validDailyPoints([
    ...state.daily.filter((point) => point.day !== day),
    {
      day,
      ratio: existingDay === undefined ? currentRatio : Math.max(existingDay.ratio, currentRatio),
    },
  ]);
  const recent = validRecentPoints([...state.recent, { at: nowMs, ratio: currentRatio }]);
  return { daily, recent };
}

/**
 * Observe one measured aggregate fee/TVL ratio: compute the classifier's
 * fee-altitude input against the trailing daily high-water baseline, then fold
 * the observation into the bounded state.
 *
 * Baseline = max prior measured ratio in the daily ring (each day stores its
 * high-water ratio so an intraday low streak cannot collapse the baseline).
 * Thin requires the current ratio <= 0.5x baseline for >= 2 consecutive
 * observations (current + recent ring). An unknown aggregate ratio leaves the
 * state untouched and returns input=null (fail-open).
 */
export function observeFeeAltitude(
  state: MarketStageFeeAltitudeState,
  currentRatio: number | null,
  nowMs: number,
): MarketStageFeeAltitudeObservation {
  if (currentRatio === null || !isFiniteNonNegative(currentRatio)) {
    return { input: null, state };
  }
  return {
    input: feeAltitudeInput(state, currentRatio),
    state: nextFeeAltitudeState(state, currentRatio, nowMs),
  };
}

/**
 * Aggregate measured (datapi-only) scan-set fee/TVL ratio: sum of measured
 * 24h fees over sum of TVL across qualifying pools. `feeAprPct` is
 * `fees24h × 365 × 100 / tvl`, so the ratio is the TVL-weighted average APR
 * divided by 36,500. Unmeasured (modeled/heuristic) observations never
 * contribute; no qualifying pool returns null (unknown).
 */
export function aggregateMeasuredFeeTvlRatio(
  observations: ReadonlyArray<MeasuredFeeTvlObservation>,
): number | null {
  let weightedApr = 0;
  let totalTvl = 0;
  for (const observation of observations) {
    if (observation.measured !== true) continue;
    if (!isFinitePositive(observation.tvlUsd)) continue;
    if (!isFiniteNonNegative(observation.feeAprPct)) continue;
    weightedApr += observation.feeAprPct * observation.tvlUsd;
    totalTvl += observation.tvlUsd;
  }
  if (!(totalTvl > 0)) return null;
  const ratio = weightedApr / (36_500 * totalTvl);
  return Number.isFinite(ratio) ? ratio : null;
}
