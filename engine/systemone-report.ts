/**
 * System One verdict outcome report: Brier scores / reliability buckets per
 * Noul and stress-threshold expectancy lift against closed-position PnL.
 * Pure builder + read-only SQLite loader; `prism systemone report` calls it.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { SYSTEMONE_DEFAULT_HALVE_THRESHOLD } from "./systemone-contract.js";
import type { JsonValue } from "./services.js";

export interface SystemOneReportPosition {
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  readonly openedAt: number | null;
  readonly closedAt: number | null;
  readonly exitReason: string | null;
  readonly positionMode: string | null;
  readonly depositedUsd: number | null;
}

export interface SystemOneObservedEventLabels {
  readonly drainRisk?: boolean | null | undefined;
  readonly washManipulation?: boolean | null | undefined;
  readonly spikeExhaustion?: boolean | null | undefined;
}

export interface SystemOneReportVerdictRow {
  readonly id: number;
  readonly timestamp: number;
  /** Budget-reservation timestamp charged before transport (falls back to timestamp). */
  readonly budgetReservedAtMs?: number | null | undefined;
  /** Shared batch request identity, when recorded. */
  readonly requestId?: string | null | undefined;
  readonly poolAddress: string;
  readonly positionId: string | null;
  readonly provider: string;
  readonly model: string;
  readonly contractVersion: string;
  readonly fromCache: boolean;
  readonly providerAttempted?: boolean | undefined;
  readonly failure: string | null;
  readonly estimatedCostUsd: number | null;
  readonly judgmentsJson: string | null;
  readonly stressScore: number | null;
  readonly threshold: number | null;
  readonly halveApplied: boolean;
  readonly position: SystemOneReportPosition | null;
  /** Observed drain/manipulation/exhaustion event labels, when recorded. */
  readonly observedEvents?: SystemOneObservedEventLabels | null | undefined;
}

export interface SystemOneReportReservationRow {
  readonly requestId: string;
  readonly reservedAtMs: number;
  readonly estimatedCostUsd: number | null;
}

export interface SystemOneReportOptions {
  readonly days: number;
  readonly minSamples: number;
  readonly threshold: number;
  readonly dailyBudgetUsd: number;
  readonly nowMs: number;
  /** Durable pre-dispatch reservations (full request cost, one per request). */
  readonly reservations?: ReadonlyArray<SystemOneReportReservationRow> | undefined;
}

export interface SystemOneReliabilityBucket {
  readonly lower: number;
  readonly upper: number;
  readonly count: number;
  readonly avgPrediction: number | null;
  readonly actualWinRate: number | null;
  readonly brier: number | null;
}

export interface SystemOneNoulMetrics {
  readonly samples: number;
  readonly brier: number | null;
  readonly reliabilityBuckets: ReadonlyArray<SystemOneReliabilityBucket>;
}

export interface SystemOneExpectancyCohort {
  readonly count: number;
  readonly winRate: number | null;
  readonly profitFactor: number | null;
  readonly netPnlUsd: number;
  readonly avgPnlUsd: number | null;
  readonly grossWinsUsd: number;
  readonly grossLossesUsd: number;
}

export interface SystemOneReport {
  readonly generatedAt: string;
  readonly windowDays: number;
  readonly sinceMs: number;
  readonly threshold: number;
  readonly minSamples: number;
  readonly verdicts: {
    readonly total: number;
    readonly ok: number;
    readonly failed: number;
    /** Local breaker/budget/limit refusals never sent to the provider. */
    readonly localSkips: number;
    readonly failureRate: number | null;
    readonly cacheHits: number;
    readonly cacheHitRate: number | null;
    readonly halveApplied: number;
    readonly estimatedSpendUsd: number;
    readonly spendTodayUsd: number;
    readonly dailyBudgetUsd: number;
    readonly withinDailyBudget: boolean;
  };
  readonly coverage: {
    readonly linkedVerdicts: number;
    readonly closedLinkedSamples: number;
    readonly coverageRate: number | null;
  };
  readonly calibration: {
    readonly available: boolean;
    readonly reason: string | null;
  };
  readonly brier: {
    readonly drain_risk: number | null;
    readonly wash_manipulation: number | null;
    readonly spike_exhaustion: number | null;
    readonly regime_stress: number | null;
  };
  readonly reliability: {
    readonly drain_risk: ReadonlyArray<SystemOneReliabilityBucket>;
    readonly wash_manipulation: ReadonlyArray<SystemOneReliabilityBucket>;
    readonly spike_exhaustion: ReadonlyArray<SystemOneReliabilityBucket>;
    readonly regime_stress: ReadonlyArray<SystemOneReliabilityBucket>;
  };
  readonly expectancy: {
    readonly threshold: number;
    readonly high: SystemOneExpectancyCohort;
    readonly low: SystemOneExpectancyCohort;
    readonly lift: {
      readonly winRateDelta: number | null;
      readonly profitFactorDelta: number | null;
      readonly netPnlUsdDelta: number;
      readonly avgPnlUsdDelta: number | null;
    };
  };
  readonly readyForPromotion: boolean;
  readonly promotionChecks: {
    readonly minSamplesMet: boolean;
    readonly bothCohortsPresent: boolean;
    readonly positiveHighNetPnl: boolean;
    readonly expectancyLift: boolean;
  };
}

type NoulKey = "drain_risk" | "wash_manipulation" | "spike_exhaustion" | "regime_stress";

function observedOutcome(value: boolean | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return value ? 1 : 0;
}

const NOUL_KEYS: ReadonlyArray<NoulKey> = [
  "drain_risk",
  "wash_manipulation",
  "spike_exhaustion",
  "regime_stress",
];

const NOUL_FIELD_NAMES: Readonly<Record<NoulKey, ReadonlyArray<string>>> = {
  drain_risk: ["drainRiskNoul", "drain_risk"],
  wash_manipulation: ["washManipulationNoul", "wash_manipulation"],
  spike_exhaustion: ["spikeExhaustionNoul", "spike_exhaustion"],
  regime_stress: ["regimeStressNoul", "regime_stress"],
};

function parseJudgmentsRecord(raw: string | null): { readonly [key: string]: JsonValue } | null {
  if (raw === null || raw.trim() === "") return null;
  try {
    // SAFETY: JSON.parse output is read field-by-field with tag checks below.
    const parsed = JSON.parse(raw) as JsonValue;
    if (parsed === null || Object.prototype.toString.call(parsed) !== "[object Object]") {
      return null;
    }
    // SAFETY: object-tag check above establishes a JSON object map.
    return parsed as { readonly [key: string]: JsonValue };
  } catch {
    return null;
  }
}

// oxlint-disable-next-line complexity -- field-name fallbacks + aggregate fallback for legacy rows.
function readNoulValue(
  judgments: { readonly [key: string]: JsonValue } | null,
  key: NoulKey,
): number | null {
  if (judgments === null) return null;
  for (const field of NOUL_FIELD_NAMES[key]) {
    const value = judgments[field];
    if (value === undefined || value === null) continue;
    // SAFETY: object-tag branch reads only the optional `noul` field of a JSON object.
    const nested = value as { readonly [key: string]: JsonValue };
    const candidate =
      Object.prototype.toString.call(value) === "[object Object]" ? nested.noul : value;
    if (
      candidate === undefined ||
      Object.prototype.toString.call(candidate) !== "[object Number]"
    ) {
      continue;
    }
    const n = Number(candidate);
    if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
  }
  if (key === "regime_stress") {
    const parts = [
      readNoulValue(judgments, "drain_risk"),
      readNoulValue(judgments, "wash_manipulation"),
      readNoulValue(judgments, "spike_exhaustion"),
    ].filter((value): value is number => value !== null);
    return parts.length > 0 ? Math.max(...parts) : null;
  }
  return null;
}

interface CalibrationSample {
  readonly positionId: string;
  readonly verdictId: number;
  readonly judgments: { readonly [key: string]: JsonValue } | null;
  readonly observedEvents: SystemOneObservedEventLabels;
}

function isJsonBoolean(value: boolean | null | undefined): boolean {
  return value === true || value === false;
}

function hasObservedEventLabel(labels: SystemOneObservedEventLabels | null | undefined): boolean {
  return (
    labels !== null &&
    labels !== undefined &&
    (isJsonBoolean(labels.drainRisk) ||
      isJsonBoolean(labels.washManipulation) ||
      isJsonBoolean(labels.spikeExhaustion))
  );
}

function collectCalibrationSamples(
  rows: ReadonlyArray<SystemOneReportVerdictRow>,
): ReadonlyArray<CalibrationSample> {
  // One prediction per position (latest linked verdict), evaluated against
  // the explicitly recorded observed event labels — never against PnL.
  const byPosition = new Map<string, CalibrationSample>();
  for (const row of rows) {
    if (row.positionId === null || row.failure !== null) continue;
    if (
      !hasObservedEventLabel(row.observedEvents) ||
      row.observedEvents === null ||
      row.observedEvents === undefined
    ) {
      continue;
    }
    const sample: CalibrationSample = {
      positionId: row.positionId,
      verdictId: row.id,
      judgments: parseJudgmentsRecord(row.judgmentsJson),
      observedEvents: row.observedEvents,
    };
    const existing = byPosition.get(row.positionId);
    if (existing === undefined || sample.verdictId > existing.verdictId) {
      byPosition.set(row.positionId, sample);
    }
  }
  return [...byPosition.values()];
}

function stressForRow(
  row: SystemOneReportVerdictRow,
  judgments: { readonly [key: string]: JsonValue } | null,
): number | null {
  if (row.stressScore !== null && Number.isFinite(row.stressScore)) return row.stressScore;
  return readNoulValue(judgments, "regime_stress");
}

function mean(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

interface BrierAndBuckets {
  readonly brier: number | null;
  readonly buckets: ReadonlyArray<SystemOneReliabilityBucket>;
}

function computeBrierAndBuckets(
  samples: ReadonlyArray<{ readonly prediction: number; readonly outcome: number }>,
): BrierAndBuckets {
  const brier =
    samples.length === 0
      ? null
      : samples.reduce((sum, sample) => sum + (sample.prediction - sample.outcome) ** 2, 0) /
        samples.length;
  const ranges: ReadonlyArray<readonly [number, number]> = [
    [0, 0.2],
    [0.2, 0.4],
    [0.4, 0.6],
    [0.6, 0.8],
    [0.8, 1.000_001],
  ];
  const buckets = ranges.map(([lower, upper]) => {
    const members = samples.filter(
      (sample) => sample.prediction >= lower && sample.prediction < upper,
    );
    return {
      lower,
      upper: upper > 1 ? 1 : upper,
      count: members.length,
      avgPrediction: mean(members.map((member) => member.prediction)),
      actualWinRate: mean(members.map((member) => member.outcome)),
      brier:
        members.length === 0
          ? null
          : members.reduce((sum, member) => sum + (member.prediction - member.outcome) ** 2, 0) /
            members.length,
    };
  });
  return { brier, buckets };
}

function computeCohort(pnls: ReadonlyArray<number>): SystemOneExpectancyCohort {
  const wins = pnls.filter((pnl) => pnl > 0);
  const losses = pnls.filter((pnl) => pnl <= 0);
  const grossWinsUsd = wins.reduce((sum, pnl) => sum + pnl, 0);
  const grossLossesUsd = Math.abs(losses.reduce((sum, pnl) => sum + pnl, 0));
  const netPnlUsd = pnls.reduce((sum, pnl) => sum + pnl, 0);
  const profitFactor =
    pnls.length === 0
      ? null
      : grossLossesUsd > 0
        ? grossWinsUsd / grossLossesUsd
        : grossWinsUsd > 0
          ? null
          : 0;
  return {
    count: pnls.length,
    winRate: pnls.length === 0 ? null : wins.length / pnls.length,
    profitFactor,
    netPnlUsd,
    avgPnlUsd: mean(pnls),
    grossWinsUsd,
    grossLossesUsd,
  };
}

function pnlFinite(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

interface ClosedSample {
  readonly positionId: string;
  readonly verdictId: number;
  readonly timestamp: number;
  readonly pnlUsd: number;
  readonly pnlSol: number | null;
  readonly holdMs: number | null;
  readonly exitReason: string | null;
  readonly judgments: { readonly [key: string]: JsonValue } | null;
  readonly stress: number | null;
}

function collectClosedSamples(
  rows: ReadonlyArray<SystemOneReportVerdictRow>,
): ReadonlyArray<ClosedSample> {
  // One outcome per position: keep the latest linked verdict row (cached
  // consumption / fresh re-consult) so shadow rows never double-count.
  const byPosition = new Map<string, ClosedSample>();
  for (const row of rows) {
    if (row.positionId === null || row.position === null) continue;
    if (row.failure !== null) continue;
    if (!pnlFinite(row.position.realizedPnlUsd)) continue;
    const judgments = parseJudgmentsRecord(row.judgmentsJson);
    const sample: ClosedSample = {
      positionId: row.positionId,
      verdictId: row.id,
      timestamp: row.timestamp,
      pnlUsd: row.position.realizedPnlUsd,
      pnlSol: row.position.realizedPnlSol,
      holdMs:
        row.position.closedAt !== null && row.position.openedAt !== null
          ? Math.max(0, row.position.closedAt - row.position.openedAt)
          : null,
      exitReason: row.position.exitReason,
      judgments,
      stress: stressForRow(row, judgments),
    };
    const existing = byPosition.get(row.positionId);
    if (existing === undefined || sample.verdictId > existing.verdictId) {
      byPosition.set(row.positionId, sample);
    }
  }
  return [...byPosition.values()];
}

function pfComparable(cohort: SystemOneExpectancyCohort): number {
  if (cohort.profitFactor !== null) return cohort.profitFactor;
  return cohort.grossWinsUsd > 0 ? Number.POSITIVE_INFINITY : 0;
}

// oxlint-disable-next-line complexity -- single report assembly across verdicts/Brier/reliability/expectancy.
export function buildSystemOneReport(
  rows: ReadonlyArray<SystemOneReportVerdictRow>,
  options: SystemOneReportOptions,
): SystemOneReport {
  // Local breaker/budget/limit refusals never reached the provider; count
  // them separately so failureRate reflects actual provider attempts only.
  const localSkips = rows.filter((row) => row.providerAttempted === false).length;
  const attemptedRows = rows.filter((row) => row.providerAttempted !== false);
  const total = attemptedRows.length;
  const okRows = attemptedRows.filter((row) => row.failure === null);
  const failedRows = attemptedRows.filter((row) => row.failure !== null);
  const cacheHits = attemptedRows.filter((row) => row.fromCache).length;
  const billableRows = attemptedRows.filter((row) => !row.fromCache);
  const rowCostUsd = (row: SystemOneReportVerdictRow): number =>
    row.estimatedCostUsd !== null && Number.isFinite(row.estimatedCostUsd)
      ? Math.max(0, row.estimatedCostUsd)
      : 0;
  // Durable reservations carry the full request cost and are counted once per
  // request; verdict shares are added only for requests without a reservation
  // (partial batch persistence must not understate spend).
  const reservations = options.reservations ?? [];
  const reservedRequestIds = new Set(reservations.map((row) => row.requestId));
  const reservationCostUsd = (row: SystemOneReportReservationRow): number =>
    row.estimatedCostUsd !== null && Number.isFinite(row.estimatedCostUsd)
      ? Math.max(0, row.estimatedCostUsd)
      : 0;
  const uncoveredVerdicts = billableRows.filter(
    (row) =>
      row.requestId === null ||
      row.requestId === undefined ||
      row.requestId === "" ||
      !reservedRequestIds.has(row.requestId),
  );
  const estimatedSpendUsd =
    reservations.reduce((sum, row) => sum + reservationCostUsd(row), 0) +
    uncoveredVerdicts.reduce((sum, row) => sum + rowCostUsd(row), 0);
  const dayStart = Math.floor(options.nowMs / 86_400_000) * 86_400_000;
  const spendTodayUsd =
    reservations
      .filter((row) => row.reservedAtMs >= dayStart)
      .reduce((sum, row) => sum + reservationCostUsd(row), 0) +
    uncoveredVerdicts
      .filter((row) => (row.budgetReservedAtMs ?? row.timestamp) >= dayStart)
      .reduce((sum, row) => sum + rowCostUsd(row), 0);
  const closed = collectClosedSamples(rows);
  const calibrationSamples = collectCalibrationSamples(rows);
  const samplesByNoul: Record<NoulKey, Array<{ prediction: number; outcome: number }>> = {
    drain_risk: [],
    wash_manipulation: [],
    spike_exhaustion: [],
    regime_stress: [],
  };
  for (const sample of calibrationSamples) {
    const labels = sample.observedEvents;
    const drain = observedOutcome(labels?.drainRisk);
    const wash = observedOutcome(labels?.washManipulation);
    const spike = observedOutcome(labels?.spikeExhaustion);
    const outcomes: Record<NoulKey, number | null> = {
      drain_risk: drain,
      wash_manipulation: wash,
      spike_exhaustion: spike,
      regime_stress:
        drain !== null && wash !== null && spike !== null
          ? drain === 1 || wash === 1 || spike === 1
            ? 1
            : 0
          : null,
    };
    for (const key of NOUL_KEYS) {
      const outcome = outcomes[key];
      if (outcome === null) continue;
      const prediction = readNoulValue(sample.judgments, key);
      if (prediction !== null) samplesByNoul[key].push({ prediction, outcome });
    }
  }
  const calibrationAvailable = NOUL_KEYS.some((key) => samplesByNoul[key].length > 0);
  const noulMetrics: Record<
    NoulKey,
    { brier: number | null; buckets: ReadonlyArray<SystemOneReliabilityBucket> }
  > = {
    drain_risk: computeBrierAndBuckets(samplesByNoul.drain_risk),
    wash_manipulation: computeBrierAndBuckets(samplesByNoul.wash_manipulation),
    spike_exhaustion: computeBrierAndBuckets(samplesByNoul.spike_exhaustion),
    regime_stress: computeBrierAndBuckets(samplesByNoul.regime_stress),
  };
  const highPnls = closed
    .filter((sample) => sample.stress !== null && sample.stress >= options.threshold)
    .map((sample) => sample.pnlUsd);
  const lowPnls = closed
    .filter((sample) => sample.stress !== null && sample.stress < options.threshold)
    .map((sample) => sample.pnlUsd);
  const high = computeCohort(highPnls);
  const low = computeCohort(lowPnls);
  const netPnlUsdDelta = high.netPnlUsd - low.netPnlUsd;
  const winRateDelta =
    high.winRate !== null && low.winRate !== null ? high.winRate - low.winRate : null;
  const rawProfitFactorDelta =
    high.count > 0 && low.count > 0 ? pfComparable(high) - pfComparable(low) : null;
  const profitFactorDelta =
    rawProfitFactorDelta !== null && Number.isFinite(rawProfitFactorDelta)
      ? rawProfitFactorDelta
      : null;
  const avgPnlUsdDelta =
    high.avgPnlUsd !== null && low.avgPnlUsd !== null ? high.avgPnlUsd - low.avgPnlUsd : null;
  const minSamplesMet = closed.length >= options.minSamples;
  const bothCohortsPresent = high.count > 0 && low.count > 0;
  const positiveHighNetPnl = high.count > 0 && high.netPnlUsd > 0;
  const profitFactorLift = bothCohortsPresent && pfComparable(high) > pfComparable(low);
  const expectancyLift =
    bothCohortsPresent &&
    high.netPnlUsd > low.netPnlUsd &&
    ((winRateDelta !== null && winRateDelta > 0) || profitFactorLift);
  const dailyBudgetUsd = options.dailyBudgetUsd;
  const withinDailyBudget = dailyBudgetUsd <= 0 || spendTodayUsd <= dailyBudgetUsd;
  const linkedVerdicts = attemptedRows.filter((row) => row.positionId !== null).length;
  const failureRate = total === 0 ? null : failedRows.length / total;
  const cacheHitRate = total === 0 ? null : cacheHits / total;
  return {
    generatedAt: new Date(options.nowMs).toISOString(),
    windowDays: options.days,
    sinceMs: options.nowMs - options.days * 86_400_000,
    threshold: options.threshold,
    minSamples: options.minSamples,
    verdicts: {
      total,
      ok: okRows.length,
      failed: failedRows.length,
      localSkips,
      failureRate,
      cacheHits,
      cacheHitRate,
      halveApplied: rows.filter((row) => row.halveApplied).length,
      estimatedSpendUsd,
      spendTodayUsd,
      dailyBudgetUsd,
      withinDailyBudget,
    },
    coverage: {
      linkedVerdicts,
      closedLinkedSamples: closed.length,
      coverageRate: total === 0 ? null : closed.length / total,
    },
    brier: {
      drain_risk: noulMetrics.drain_risk.brier,
      wash_manipulation: noulMetrics.wash_manipulation.brier,
      spike_exhaustion: noulMetrics.spike_exhaustion.brier,
      regime_stress: noulMetrics.regime_stress.brier,
    },
    calibration: {
      available: calibrationAvailable,
      reason: calibrationAvailable
        ? null
        : "unavailable: no observed drain/manipulation/exhaustion event labels linked to verdicts",
    },
    reliability: {
      drain_risk: noulMetrics.drain_risk.buckets,
      wash_manipulation: noulMetrics.wash_manipulation.buckets,
      spike_exhaustion: noulMetrics.spike_exhaustion.buckets,
      regime_stress: noulMetrics.regime_stress.buckets,
    },
    expectancy: {
      threshold: options.threshold,
      high,
      low,
      lift: {
        winRateDelta,
        profitFactorDelta,
        netPnlUsdDelta,
        avgPnlUsdDelta,
      },
    },
    readyForPromotion: minSamplesMet && bothCohortsPresent && positiveHighNetPnl && expectancyLift,
    promotionChecks: {
      minSamplesMet,
      bothCohortsPresent,
      positiveHighNetPnl,
      expectancyLift,
    },
  };
}

interface DbReportRow {
  readonly id: number;
  readonly timestamp: number;
  readonly budget_reserved_at_ms: number | null;
  readonly request_id: string | null;
  readonly pool_address: string;
  readonly position_id: string | null;
  readonly ladder_pair_id: string | null;
  readonly provider: string;
  readonly model: string;
  readonly contract_version: string;
  readonly from_cache: number | null;
  readonly provider_attempted: number | null;
  readonly failure: string | null;
  readonly estimated_cost_usd: number | null;
  readonly judgments_json: string | null;
  readonly stress_score: number | null;
  readonly threshold: number | null;
  readonly halve_applied: number | null;
  readonly pos_realized_pnl_usd: number | null;
  readonly pos_realized_pnl_sol: number | null;
  readonly pos_opened_at: number | null;
  readonly pos_closed_at: number | null;
  readonly pos_exit_metadata: string | null;
  readonly pos_position_mode: string | null;
  readonly pos_deposited_usd: number | null;
}

function parseExitReasonFromEventMetadata(raw: string | null): string | null {
  const record = parseJudgmentsRecord(raw);
  const reason = record?.exitReason;
  if (reason === undefined || reason === null) return null;
  if (Object.prototype.toString.call(reason) !== "[object String]") return null;
  // SAFETY: String-tag check above establishes a string JSON value.
  const text = reason as string;
  return text.length > 0 ? text : null;
}

function toNumberOrNull(value: number | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

interface LadderLegRow {
  readonly realized_pnl_usd: number | null;
  readonly realized_pnl_sol: number | null;
  readonly opened_at: number | null;
  readonly closed_at: number | null;
  readonly position_mode: string | null;
  readonly deposited_usd: number | null;
  readonly enter_metadata: string | null;
}

function metadataPairId(raw: string | null): string | null {
  const record = parseJudgmentsRecord(raw);
  const value = record?.pairId;
  if (value === undefined || value === null) return null;
  if (Object.prototype.toString.call(value) !== "[object String]") return null;
  // SAFETY: String-tag check above establishes a string JSON value.
  return (value as string).length > 0 ? (value as string) : null;
}

function minFinite(values: ReadonlyArray<number | null>): number | null {
  const finite = values.filter(
    (value): value is number => value !== null && Number.isFinite(value),
  );
  return finite.length === 0 ? null : Math.min(...finite);
}

function maxFinite(values: ReadonlyArray<number | null>): number | null {
  const finite = values.filter(
    (value): value is number => value !== null && Number.isFinite(value),
  );
  return finite.length === 0 ? null : Math.max(...finite);
}

function closedLegPnlUsd(leg: LadderLegRow): number | null {
  if (toNumberOrNull(leg.closed_at) === null) return null;
  const pnl = toNumberOrNull(leg.realized_pnl_usd);
  return pnl !== null && Number.isFinite(pnl) ? pnl : null;
}

function sumFiniteNumbers(values: ReadonlyArray<number | null>): number | null {
  if (values.some((value) => value === null || !Number.isFinite(value))) return null;
  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

function sumDepositedUsd(legs: ReadonlyArray<LadderLegRow>): number | null {
  const values = legs
    .map((leg) => toNumberOrNull(leg.deposited_usd))
    .filter((value): value is number => value !== null && Number.isFinite(value));
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0);
}

function aggregateLadderLegs(legs: ReadonlyArray<LadderLegRow>): SystemOneReportPosition {
  const legPnls = legs.map(closedLegPnlUsd);
  const realizedPnlUsd = sumFiniteNumbers(legPnls);
  const solPnls = legs.map((leg) => toNumberOrNull(leg.realized_pnl_sol));
  const realizedPnlSol = realizedPnlUsd === null ? null : sumFiniteNumbers(solPnls);
  return {
    realizedPnlUsd,
    realizedPnlSol,
    openedAt: minFinite(legs.map((leg) => toNumberOrNull(leg.opened_at))),
    closedAt: maxFinite(legs.map((leg) => toNumberOrNull(leg.closed_at))),
    exitReason: null,
    positionMode:
      legs.map((leg) => leg.position_mode).find((mode): mode is string => mode !== null) ?? null,
    depositedUsd: sumDepositedUsd(legs),
  };
}

function loadLadderPairPositions(
  db: Database,
  pairIds: ReadonlySet<string>,
): Map<string, SystemOneReportPosition> {
  const out = new Map<string, SystemOneReportPosition>();
  if (pairIds.size === 0) return out;
  const stmt = db.query(
    `SELECT p.realized_pnl_usd, p.realized_pnl_sol,
            p.timestamp AS opened_at,
            COALESCE(p.closed_at, p.paper_exited_at) AS closed_at,
            p.position_mode, p.deposited_usd,
            e.metadata AS enter_metadata
     FROM positions p
     JOIN position_events e ON e.position_id = p.position_id AND e.event = 'ENTER'
     WHERE e.metadata LIKE ? ESCAPE '\\'`,
  );
  for (const pairId of pairIds) {
    const escaped = pairId.replace(/[\\%_]/g, "\\$&");
    // SAFETY: the SELECT projects exactly the LadderLegRow columns.
    const rows = stmt.all(`%"pairId":"${escaped}"%`) as ReadonlyArray<LadderLegRow>;
    const legs = rows.filter((row) => metadataPairId(row.enter_metadata) === pairId);
    if (legs.length === 0) continue;
    out.set(pairId, aggregateLadderLegs(legs));
  }
  return out;
}

function reportPositionFromRow(
  row: DbReportRow,
  ladderPosition: SystemOneReportPosition | undefined,
): SystemOneReportPosition | null {
  if (row.position_id === null) return null;
  if (ladderPosition !== undefined) return ladderPosition;
  return {
    realizedPnlUsd: toNumberOrNull(row.pos_realized_pnl_usd),
    realizedPnlSol: toNumberOrNull(row.pos_realized_pnl_sol),
    openedAt: toNumberOrNull(row.pos_opened_at),
    closedAt: toNumberOrNull(row.pos_closed_at),
    exitReason: parseExitReasonFromEventMetadata(
      row.pos_exit_metadata === null ? null : String(row.pos_exit_metadata),
    ),
    positionMode: row.pos_position_mode === null ? null : String(row.pos_position_mode),
    depositedUsd: toNumberOrNull(row.pos_deposited_usd),
  };
}

// oxlint-disable-next-line complexity -- flat row projection across nullable columns.
function mapReportRow(
  row: DbReportRow,
  ladderPositions: Map<string, SystemOneReportPosition>,
): SystemOneReportVerdictRow {
  const ladderPairId =
    row.ladder_pair_id === null || row.ladder_pair_id === "" ? null : String(row.ladder_pair_id);
  const ladderPosition = ladderPairId === null ? undefined : ladderPositions.get(ladderPairId);
  return {
    id: Number(row.id),
    timestamp: Number(row.timestamp),
    budgetReservedAtMs: toNumberOrNull(row.budget_reserved_at_ms),
    requestId: row.request_id === null ? null : String(row.request_id),
    poolAddress: String(row.pool_address),
    positionId: row.position_id === null ? null : String(row.position_id),
    provider: String(row.provider),
    model: String(row.model),
    contractVersion: String(row.contract_version),
    fromCache: Number(row.from_cache ?? 0) !== 0,
    providerAttempted: Number(row.provider_attempted ?? 0) !== 0,
    failure: row.failure === null ? null : String(row.failure),
    estimatedCostUsd: toNumberOrNull(row.estimated_cost_usd),
    judgmentsJson: row.judgments_json === null ? null : String(row.judgments_json),
    stressScore: toNumberOrNull(row.stress_score),
    threshold: toNumberOrNull(row.threshold),
    halveApplied: Number(row.halve_applied ?? 0) !== 0,
    position: reportPositionFromRow(row, ladderPosition),
  };
}

/** Read-only loader for the CLI report. Missing DB/table -> empty rows. */
function isMissingReportTableOrDbError(error: Error): boolean {
  const message = error.message.toLowerCase();
  return (
    message.includes("no such table: systemone_verdicts") ||
    message.includes("no such table: systemone_budget_reservations") ||
    message.includes("unable to open database file") ||
    message.includes("cannot open database")
  );
}

export interface SystemOneReportSchemaStatus {
  readonly ready: boolean;
  readonly missingTables: ReadonlyArray<string>;
}

/** Check whether the System One report tables exist in a DB file. */
export function checkSystemOneReportSchema(dbPath: string): SystemOneReportSchemaStatus {
  const required = ["systemone_verdicts", "systemone_budget_reservations"] as const;
  if (!existsSync(dbPath)) return { ready: false, missingTables: required };
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      // SAFETY: the SELECT projects exactly the `name` column read below.
      const rows = db
        .query(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name IN ('systemone_verdicts', 'systemone_budget_reservations')`,
        )
        .all() as ReadonlyArray<{ readonly name: string }>;
      const present = new Set(rows.map((row) => row.name));
      const missingTables = required.filter((name) => !present.has(name));
      return { ready: missingTables.length === 0, missingTables };
    } finally {
      db.close();
    }
  } catch {
    return { ready: false, missingTables: required };
  }
}

export function readSystemOneReportRows(
  dbPath: string,
  sinceMs: number,
): ReadonlyArray<SystemOneReportVerdictRow> {
  if (!existsSync(dbPath)) return [];
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch (error) {
    if (error instanceof Error && isMissingReportTableOrDbError(error)) return [];
    throw error;
  }
  try {
    // SAFETY: the SELECT below projects exactly the DbReportRow columns.
    const rows = db
      .query(
        `SELECT v.id, v.timestamp, v.budget_reserved_at_ms, v.request_id,
                v.pool_address, v.position_id, v.ladder_pair_id,
                v.provider, v.model,
                v.contract_version, v.from_cache, v.provider_attempted, v.failure,
                v.estimated_cost_usd, v.judgments_json, v.stress_score, v.threshold,
                v.halve_applied,
                p.realized_pnl_usd AS pos_realized_pnl_usd,
                p.realized_pnl_sol AS pos_realized_pnl_sol,
                p.timestamp AS pos_opened_at,
                COALESCE(p.closed_at, p.paper_exited_at) AS pos_closed_at,
                (SELECT e.metadata FROM position_events e
                 WHERE e.position_id = v.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS pos_exit_metadata,
                p.position_mode AS pos_position_mode,
                p.deposited_usd AS pos_deposited_usd
         FROM systemone_verdicts v
         LEFT JOIN positions p ON p.position_id = v.position_id
         WHERE v.timestamp >= ?
         ORDER BY v.timestamp ASC, v.id ASC`,
      )
      .all(sinceMs) as ReadonlyArray<DbReportRow>;
    const ladderPairIds = new Set(
      rows
        .map((row) => row.ladder_pair_id)
        .filter((pairId): pairId is string => pairId !== null && pairId !== ""),
    );
    const ladderPositions = loadLadderPairPositions(db, ladderPairIds);
    return rows.map((row) => mapReportRow(row, ladderPositions));
  } catch (error) {
    if (error instanceof Error && isMissingReportTableOrDbError(error)) return [];
    throw error;
  } finally {
    db.close();
  }
}

/** Durable pre-dispatch reservations for the report window (missing table -> []). */
export function readSystemOneReportReservations(
  dbPath: string,
  sinceMs: number,
): ReadonlyArray<SystemOneReportReservationRow> {
  if (!existsSync(dbPath)) return [];
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch (error) {
    if (error instanceof Error && isMissingReportTableOrDbError(error)) return [];
    throw error;
  }
  try {
    // SAFETY: the SELECT projects exactly the three columns asserted here.
    const rows = db
      .query(
        `SELECT request_id, reserved_at_ms, estimated_cost_usd
         FROM systemone_budget_reservations
         WHERE reserved_at_ms >= ?
         ORDER BY reserved_at_ms ASC, request_id ASC`,
      )
      .all(sinceMs) as ReadonlyArray<{
      readonly request_id: string | null;
      readonly reserved_at_ms: number | null;
      readonly estimated_cost_usd: number | null;
    }>;
    return rows
      .filter((row) => row.request_id !== null && row.request_id !== "")
      .map((row) => ({
        requestId: String(row.request_id),
        reservedAtMs: Number(row.reserved_at_ms ?? 0),
        estimatedCostUsd: toNumberOrNull(row.estimated_cost_usd),
      }));
  } catch (error) {
    if (error instanceof Error && isMissingReportTableOrDbError(error)) return [];
    throw error;
  } finally {
    db.close();
  }
}

export interface SystemOneStatusSummary {
  readonly enabled: boolean;
  readonly provider: string;
  readonly model: string;
  readonly callsToday: number;
  readonly estimatedSpendUsd: number;
  /** null = persisted engine breaker state unavailable (unknown, never closed). */
  readonly breakerOpen: boolean | null;
}

export function buildSystemOneStatusSummary(input: {
  readonly enabled: boolean;
  readonly provider: string;
  readonly model: string;
  readonly callsToday: number;
  readonly estimatedSpendUsd: number;
  readonly breakerOpen: boolean | null;
}): SystemOneStatusSummary {
  return {
    enabled: input.enabled,
    provider: input.provider,
    model: input.model,
    callsToday: Number.isFinite(input.callsToday) ? input.callsToday : 0,
    estimatedSpendUsd: Number.isFinite(input.estimatedSpendUsd) ? input.estimatedSpendUsd : 0,
    breakerOpen: input.breakerOpen === null ? null : input.breakerOpen === true,
  };
}

export const SYSTEMONE_VERDICT_RETENTION_DAYS = 90;
export const SYSTEMONE_REPORT_DEFAULT_DAYS = 30;
export const SYSTEMONE_REPORT_DEFAULT_MIN_SAMPLES = 30;
export const SYSTEMONE_REPORT_DEFAULT_THRESHOLD = SYSTEMONE_DEFAULT_HALVE_THRESHOLD;
