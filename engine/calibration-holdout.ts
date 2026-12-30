/**
 * Out-of-sample holdout calibration for System One judgments (#555 §1).
 *
 * Evaluates the four promoted-question families (depositPick, toxicFlow,
 * recoveryHold, regimeStress) against closed-position outcomes on a strict
 * time split: a calibration/train window (closed at or before the split) and
 * an untouched holdout window (verdict recorded and close strictly after the
 * split). Samples whose prediction predates the split but whose outcome lands
 * after it are PURGED from both windows — never folded into train — so the
 * holdout has zero in-sample leakage.
 *
 * Every outcome is a measured ledger fact (realized net PnL on a closed
 * position), never a heuristic proxy:
 *   - depositPick:   depositConfidence -> realized win (pnl > 0)
 *   - toxicFlow:     toxicFlowNoul     -> realized loss (pnl < 0)
 *   - recoveryHold:  recoveryHoldNoul  -> realized win (pnl > 0)
 *   - regimeStress:  regimeStressNoul  -> realized loss (pnl < 0)
 *
 * Fail-closed: a question with fewer than `minSamples` measured holdout
 * samples (or an unmeasured judgment) reports null metrics and an explicit
 * reason; the report is never "ready" on unknown data.
 *
 * The SQLite loader is read-only and never creates or migrates a database.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import {
  readCalibrationHoldoutLedgerKernel,
  type CalibrationHoldoutLedgerKernelDeps,
} from "./blood-calibration-holdout-ledger-kernel.js";
import type { JsonValue } from "./types.js";

export const HOLDOUT_QUESTIONS = [
  "depositPick",
  "toxicFlow",
  "recoveryHold",
  "regimeStress",
] as const;
type HoldoutQuestion = (typeof HOLDOUT_QUESTIONS)[number];

export const HOLDOUT_DEFAULT_MIN_SAMPLES = 30;
export const HOLDOUT_DEFAULT_FILTER_THRESHOLD = 0.5;
export const HOLDOUT_DEFAULT_TRAIN_FRACTION = 0.6;
const HOLDOUT_ECE_BINS = 10;

export interface CalibrationHoldoutOptions {
  readonly minSamples: number;
  readonly filterThreshold: number;
  readonly trainFraction: number;
  readonly splitAtMs: number | null;
  readonly nowMs: number;
}

interface HoldoutPositionRow {
  readonly positionId: string;
  readonly openedAt: number | null;
  readonly closedAt: number;
  readonly realizedPnlUsd: number;
  readonly depositedUsd: number | null;
  readonly positionMode: string | null;
  readonly isLive: boolean;
}

interface HoldoutVerdictRow {
  readonly id: number;
  readonly timestamp: number;
  readonly positionId: string;
  readonly provider: string;
  readonly model: string;
  readonly contractVersion: string;
  readonly judgmentsJson: string | null;
  readonly stressScore: number | null;
}

interface HoldoutSignalSnapshotRow {
  readonly id: number;
  readonly timestamp: number;
  readonly outcomeRecordedAt: number;
  readonly pnlUsd: number;
  readonly action: string;
  readonly confidence: number;
  readonly feeIlRatio: number;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
  readonly tvlUsd: number;
  readonly feeIlKnown: boolean;
  readonly volumeAuthKnown: boolean;
  readonly binUtilKnown: boolean;
  readonly positionMode: string | null;
}

export interface HoldoutSource {
  readonly readable: boolean;
  readonly reason: string | null;
  readonly missingTables: readonly string[];
  readonly closedPositions: readonly HoldoutPositionRow[];
  readonly verdicts: readonly HoldoutVerdictRow[];
  readonly signalSnapshots: readonly HoldoutSignalSnapshotRow[];
}

interface ReliabilityBucket {
  readonly lower: number;
  readonly upper: number;
  readonly count: number;
  readonly avgPrediction: number | null;
  readonly actualRate: number | null;
  readonly brier: number | null;
}

interface HoldoutCohortMetrics {
  readonly count: number;
  readonly netPnlUsd: number;
  readonly grossWinsUsd: number;
  readonly grossLossesUsd: number;
  readonly profitFactor: number | null;
  readonly profitFactorUnbounded: boolean;
  readonly winRate: number | null;
  readonly avgPnlUsd: number | null;
}

interface ProfitFactorLift {
  readonly available: boolean;
  readonly reason: string | null;
  readonly baseline: HoldoutCohortMetrics | null;
  readonly filtered: HoldoutCohortMetrics | null;
  readonly netPnlUsdDelta: number | null;
  readonly avgPnlUsdDelta: number | null;
  readonly winRateDelta: number | null;
  readonly profitFactorLift: number | null;
  readonly profitFactorLiftUnbounded: "positive" | "negative" | null;
}

export interface HoldoutQuestionReport {
  readonly question: HoldoutQuestion;
  readonly outcomeBasis: "realized_win" | "realized_loss";
  readonly filterRule: "favor_high" | "avoid_high";
  readonly train: { readonly samples: number; readonly measured: number };
  readonly holdout: {
    readonly samples: number;
    readonly measured: number;
    readonly available: boolean;
    readonly reason: string | null;
    readonly brier: number | null;
    readonly baseBrier: number | null;
    readonly brierSkill: number | null;
    readonly ece: number | null;
    readonly positiveRate: number | null;
    readonly meanPrediction: number | null;
    readonly reliability: readonly ReliabilityBucket[];
  };
  readonly pfLift: ProfitFactorLift;
}

interface HoldoutSignalBaseline {
  readonly available: boolean;
  readonly reason: string | null;
  readonly trainSamples: number;
  readonly holdoutSamples: number;
  readonly purgedSamples: number;
  readonly holdout: HoldoutCohortMetrics | null;
}

export interface CalibrationHoldoutReport {
  readonly ok: boolean;
  readonly code: string | null;
  readonly generatedAt: string;
  readonly split: {
    readonly method: "timestamp" | "explicit";
    readonly splitAtMs: number | null;
    readonly trainFraction: number;
    readonly trainSamples: number;
    readonly holdoutSamples: number;
    readonly purgedSamples: number;
    readonly totalClosedSamples: number;
  };
  readonly thresholds: {
    readonly minSamples: number;
    readonly filterThreshold: number;
    readonly trainFraction: number;
  };
  readonly sources: {
    readonly readable: boolean;
    readonly reason: string | null;
    readonly missingTables: readonly string[];
    readonly closedPositions: number;
    readonly liveClosedPositions: number;
    readonly paperClosedPositions: number;
    readonly verdicts: number;
    readonly signalSnapshots: number;
    readonly joinedSamples: number;
  };
  readonly questions: Readonly<Record<HoldoutQuestion, HoldoutQuestionReport>>;
  readonly signalBaseline: HoldoutSignalBaseline;
  readonly calibrationReady: boolean;
  readonly failures: readonly string[];
}

interface QuestionPredictions {
  readonly depositPick: number | null;
  readonly toxicFlow: number | null;
  readonly recoveryHold: number | null;
  readonly regimeStress: number | null;
}

interface ClosedSample {
  readonly positionId: string;
  readonly verdictId: number;
  readonly verdictTimestamp: number;
  readonly closedAt: number;
  readonly pnlUsd: number;
  readonly predictions: QuestionPredictions;
}

const EMPTY_PREDICTIONS: QuestionPredictions = {
  depositPick: null,
  toxicFlow: null,
  recoveryHold: null,
  regimeStress: null,
};

function isJsonObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

function parseJsonObject(raw: string | null): { readonly [key: string]: JsonValue } | null {
  if (raw === null || raw.trim() === "") return null;
  try {
    // SAFETY: JSON.parse output is validated by isJsonObject before use.
    const parsed = JSON.parse(raw) as JsonValue;
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readNumberValue(value: JsonValue | undefined): number | null {
  if (value === undefined) return null;
  if (Object.prototype.toString.call(value) === "[object Number]") {
    // SAFETY: object tag check above establishes a JSON number.
    const n = value as number;
    return Number.isFinite(n) ? n : null;
  }
  if (isJsonObject(value)) {
    const nested = value["noul"];
    if (nested !== undefined && Object.prototype.toString.call(nested) === "[object Number]") {
      // SAFETY: object tag check above establishes a JSON number.
      const n = nested as number;
      return Number.isFinite(n) ? n : null;
    }
  }
  return null;
}

function readUnitNumber(
  record: { readonly [key: string]: JsonValue } | null,
  keys: readonly string[],
): number | null {
  if (record === null) return null;
  for (const key of keys) {
    const value = readNumberValue(record[key]);
    if (value !== null && value >= 0 && value <= 1) return value;
  }
  return null;
}

const DEPOSIT_CHOICES = new Set(["spot", "curve", "bidask"]);

function readDepositPickConfidence(
  record: { readonly [key: string]: JsonValue } | null,
): number | null {
  if (record === null) return null;
  const pick = record["depositPick"];
  if (pick === undefined || Object.prototype.toString.call(pick) !== "[object String]") return null;
  // SAFETY: object tag check above establishes a JSON string.
  if (!DEPOSIT_CHOICES.has(pick as string)) return null;
  const confidence = readNumberValue(record["depositConfidence"]);
  return confidence !== null && confidence >= 0 && confidence <= 1 ? confidence : null;
}

function extractPredictions(
  judgmentsJson: string | null,
  stressScore: number | null,
): QuestionPredictions {
  const record = parseJsonObject(judgmentsJson);
  if (record === null) return EMPTY_PREDICTIONS;
  const regimeFromJudgment = readUnitNumber(record, ["regimeStressNoul", "regime_stress"]);
  const regimeStress =
    regimeFromJudgment !== null
      ? regimeFromJudgment
      : stressScore !== null && Number.isFinite(stressScore) && stressScore >= 0 && stressScore <= 1
        ? stressScore
        : null;
  return {
    depositPick: readDepositPickConfidence(record),
    toxicFlow: readUnitNumber(record, ["toxicFlowNoul", "toxic_flow"]),
    recoveryHold: readUnitNumber(record, ["recoveryHoldNoul", "recovery_hold"]),
    regimeStress,
  };
}

function latestVerdictByPosition(
  verdicts: readonly HoldoutVerdictRow[],
): Map<string, HoldoutVerdictRow> {
  const latest = new Map<string, HoldoutVerdictRow>();
  for (const verdict of verdicts) {
    const existing = latest.get(verdict.positionId);
    if (existing === undefined || verdict.id > existing.id) latest.set(verdict.positionId, verdict);
  }
  return latest;
}

function buildClosedSamples(source: HoldoutSource): readonly ClosedSample[] {
  const positionsById = new Map<string, HoldoutPositionRow>();
  for (const position of source.closedPositions) positionsById.set(position.positionId, position);
  const latest = latestVerdictByPosition(source.verdicts);
  const samples: ClosedSample[] = [];
  for (const [positionId, verdict] of latest) {
    const position = positionsById.get(positionId);
    if (position === undefined) continue;
    samples.push({
      positionId,
      verdictId: verdict.id,
      verdictTimestamp: verdict.timestamp,
      closedAt: position.closedAt,
      pnlUsd: position.realizedPnlUsd,
      predictions: extractPredictions(verdict.judgmentsJson, verdict.stressScore),
    });
  }
  samples.sort((a, b) => {
    if (a.closedAt !== b.closedAt) return a.closedAt - b.closedAt;
    if (a.positionId !== b.positionId) return a.positionId < b.positionId ? -1 : 1;
    return a.verdictId - b.verdictId;
  });
  return samples;
}

function uniqueSorted(values: readonly number[]): readonly number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

function deriveSplitAt(samples: readonly ClosedSample[], trainFraction: number): number | null {
  const unique = uniqueSorted(samples.map((sample) => sample.closedAt));
  if (unique.length < 2) return null;
  const rawIndex = Math.ceil(unique.length * trainFraction) - 1;
  const index = Math.min(unique.length - 2, Math.max(0, rawIndex));
  return unique[index] ?? null;
}

interface SplitSamples {
  readonly splitAtMs: number | null;
  readonly method: "timestamp" | "explicit";
  readonly train: readonly ClosedSample[];
  readonly holdout: readonly ClosedSample[];
  readonly purged: readonly ClosedSample[];
}

function samplePartition(sample: ClosedSample, splitAtMs: number): "train" | "holdout" | "purged" {
  if (sample.closedAt <= splitAtMs && sample.verdictTimestamp <= splitAtMs) return "train";
  if (sample.closedAt > splitAtMs && sample.verdictTimestamp >= splitAtMs) return "holdout";
  return "purged";
}

function partitionSamples(
  samples: readonly ClosedSample[],
  options: CalibrationHoldoutOptions,
): SplitSamples {
  const explicit = options.splitAtMs !== null && Number.isFinite(options.splitAtMs);
  const splitAtMs = explicit ? options.splitAtMs : deriveSplitAt(samples, options.trainFraction);
  const method = explicit ? "explicit" : "timestamp";
  if (splitAtMs === null) {
    return { splitAtMs: null, method, train: [], holdout: [], purged: samples };
  }
  const train: ClosedSample[] = [];
  const holdout: ClosedSample[] = [];
  const purged: ClosedSample[] = [];
  for (const sample of samples) {
    const part = samplePartition(sample, splitAtMs);
    if (part === "train") train.push(sample);
    else if (part === "holdout") holdout.push(sample);
    else purged.push(sample);
  }
  return { splitAtMs, method, train, holdout, purged };
}

function meanOf(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

interface CalibrationPairs {
  readonly brier: number;
  readonly baseBrier: number;
  readonly brierSkill: number | null;
  readonly ece: number;
  readonly positiveRate: number;
  readonly meanPrediction: number;
  readonly reliability: readonly ReliabilityBucket[];
}

function buildReliabilityBuckets(
  samples: readonly { readonly prediction: number; readonly outcome: number }[],
): readonly ReliabilityBucket[] {
  const buckets: ReliabilityBucket[] = [];
  for (let index = 0; index < HOLDOUT_ECE_BINS; index += 1) {
    const lower = index / HOLDOUT_ECE_BINS;
    const upper = (index + 1) / HOLDOUT_ECE_BINS;
    const members = samples.filter((sample) =>
      index === HOLDOUT_ECE_BINS - 1
        ? sample.prediction >= lower && sample.prediction <= upper
        : sample.prediction >= lower && sample.prediction < upper,
    );
    const brier =
      members.length === 0
        ? null
        : members.reduce((sum, m) => sum + (m.prediction - m.outcome) ** 2, 0) / members.length;
    buckets.push({
      lower,
      upper,
      count: members.length,
      avgPrediction: meanOf(members.map((m) => m.prediction)),
      actualRate: meanOf(members.map((m) => m.outcome)),
      brier,
    });
  }
  return buckets;
}

function computeCalibration(
  samples: readonly { readonly prediction: number; readonly outcome: number }[],
): CalibrationPairs {
  const count = samples.length;
  const brier = samples.reduce((sum, s) => sum + (s.prediction - s.outcome) ** 2, 0) / count;
  const positiveRate = samples.reduce((sum, s) => sum + s.outcome, 0) / count;
  const baseBrier = samples.reduce((sum, s) => sum + (positiveRate - s.outcome) ** 2, 0) / count;
  const buckets = buildReliabilityBuckets(samples);
  const ece = buckets.reduce(
    (sum, bucket) =>
      bucket.count === 0 || bucket.avgPrediction === null || bucket.actualRate === null
        ? sum
        : sum + (bucket.count / count) * Math.abs(bucket.avgPrediction - bucket.actualRate),
    0,
  );
  return {
    brier,
    baseBrier,
    brierSkill: baseBrier > 0 ? 1 - brier / baseBrier : null,
    ece,
    positiveRate,
    meanPrediction: meanOf(samples.map((s) => s.prediction)) ?? 0,
    reliability: buckets,
  };
}

function computeCohortMetrics(pnls: readonly number[]): HoldoutCohortMetrics {
  const count = pnls.length;
  const wins = pnls.filter((pnl) => pnl > 0);
  const losses = pnls.filter((pnl) => pnl < 0);
  const grossWinsUsd = wins.reduce((sum, pnl) => sum + pnl, 0);
  const grossLossesUsd = Math.abs(losses.reduce((sum, pnl) => sum + pnl, 0));
  const netPnlUsd = pnls.reduce((sum, pnl) => sum + pnl, 0);
  const unbounded = count > 0 && grossLossesUsd === 0 && grossWinsUsd > 0;
  const profitFactor =
    count === 0 ? null : grossLossesUsd > 0 ? grossWinsUsd / grossLossesUsd : unbounded ? null : 0;
  return {
    count,
    netPnlUsd,
    grossWinsUsd,
    grossLossesUsd,
    profitFactor,
    profitFactorUnbounded: unbounded,
    winRate: count === 0 ? null : wins.length / count,
    avgPnlUsd: meanOf(pnls),
  };
}

function comparableProfitFactor(metrics: HoldoutCohortMetrics | null): number {
  if (metrics === null || metrics.count === 0) return 0;
  if (metrics.grossLossesUsd > 0) return metrics.grossWinsUsd / metrics.grossLossesUsd;
  return metrics.grossWinsUsd > 0 ? Number.POSITIVE_INFINITY : 0;
}

interface ProfitFactorDeltaResult {
  readonly value: number | null;
  readonly unbounded: "positive" | "negative" | null;
}

function profitFactorDelta(
  filtered: HoldoutCohortMetrics,
  baseline: HoldoutCohortMetrics,
): ProfitFactorDeltaResult {
  const f = comparableProfitFactor(filtered);
  const b = comparableProfitFactor(baseline);
  if (Number.isFinite(f) && Number.isFinite(b)) return { value: f - b, unbounded: null };
  if (f === b) return { value: 0, unbounded: null };
  if (f === Number.POSITIVE_INFINITY) return { value: null, unbounded: "positive" };
  return { value: null, unbounded: "negative" };
}

function outcomeFor(question: HoldoutQuestion, pnlUsd: number): number {
  if (question === "depositPick" || question === "recoveryHold") return pnlUsd > 0 ? 1 : 0;
  return pnlUsd < 0 ? 1 : 0;
}

function predictionFor(question: HoldoutQuestion, predictions: QuestionPredictions): number | null {
  return predictions[question];
}

function filterRuleFor(question: HoldoutQuestion): "favor_high" | "avoid_high" {
  return question === "depositPick" || question === "recoveryHold" ? "favor_high" : "avoid_high";
}

function passesFilter(
  rule: "favor_high" | "avoid_high",
  prediction: number,
  threshold: number,
): boolean {
  return rule === "favor_high" ? prediction >= threshold : prediction < threshold;
}

interface QuestionSample {
  readonly prediction: number;
  readonly outcome: number;
  readonly pnlUsd: number;
}

function questionSamplesFor(
  question: HoldoutQuestion,
  samples: readonly ClosedSample[],
): readonly QuestionSample[] {
  const out: QuestionSample[] = [];
  for (const sample of samples) {
    const prediction = predictionFor(question, sample.predictions);
    if (prediction === null) continue;
    out.push({
      prediction,
      outcome: outcomeFor(question, sample.pnlUsd),
      pnlUsd: sample.pnlUsd,
    });
  }
  return out;
}

function computePfLift(
  question: HoldoutQuestion,
  holdoutSamples: readonly QuestionSample[],
  minSamples: number,
  threshold: number,
): ProfitFactorLift {
  const rule = filterRuleFor(question);
  const baselinePnls = holdoutSamples.map((sample) => sample.pnlUsd);
  if (baselinePnls.length < minSamples) {
    return {
      available: false,
      reason: baselinePnls.length === 0 ? "unmeasured_judgments" : "insufficient_holdout_samples",
      baseline: null,
      filtered: null,
      netPnlUsdDelta: null,
      avgPnlUsdDelta: null,
      winRateDelta: null,
      profitFactorLift: null,
      profitFactorLiftUnbounded: null,
    };
  }
  const filteredPnls = holdoutSamples
    .filter((sample) => passesFilter(rule, sample.prediction, threshold))
    .map((sample) => sample.pnlUsd);
  if (filteredPnls.length < minSamples) {
    return {
      available: false,
      reason: "insufficient_filtered_samples",
      baseline: computeCohortMetrics(baselinePnls),
      filtered: computeCohortMetrics(filteredPnls),
      netPnlUsdDelta: null,
      avgPnlUsdDelta: null,
      winRateDelta: null,
      profitFactorLift: null,
      profitFactorLiftUnbounded: null,
    };
  }
  const baseline = computeCohortMetrics(baselinePnls);
  const filtered = computeCohortMetrics(filteredPnls);
  const pfDelta = profitFactorDelta(filtered, baseline);
  return {
    available: true,
    reason: null,
    baseline,
    filtered,
    netPnlUsdDelta: filtered.netPnlUsd - baseline.netPnlUsd,
    avgPnlUsdDelta:
      filtered.avgPnlUsd !== null && baseline.avgPnlUsd !== null
        ? filtered.avgPnlUsd - baseline.avgPnlUsd
        : null,
    winRateDelta:
      filtered.winRate !== null && baseline.winRate !== null
        ? filtered.winRate - baseline.winRate
        : null,
    profitFactorLift: pfDelta.value,
    profitFactorLiftUnbounded: pfDelta.unbounded,
  };
}

function unavailableCalibration(reason: string): HoldoutQuestionReport["holdout"] {
  return {
    samples: 0,
    measured: 0,
    available: false,
    reason,
    brier: null,
    baseBrier: null,
    brierSkill: null,
    ece: null,
    positiveRate: null,
    meanPrediction: null,
    reliability: [],
  };
}

function evaluateQuestion(
  question: HoldoutQuestion,
  split: SplitSamples,
  options: CalibrationHoldoutOptions,
): HoldoutQuestionReport {
  const trainSamples = questionSamplesFor(question, split.train);
  const holdoutSamples = questionSamplesFor(question, split.holdout);
  const baseReport = {
    question,
    outcomeBasis:
      question === "depositPick" || question === "recoveryHold"
        ? ("realized_win" as const)
        : ("realized_loss" as const),
    filterRule: filterRuleFor(question),
    train: { samples: split.train.length, measured: trainSamples.length },
  };
  if (split.splitAtMs === null) {
    return {
      ...baseReport,
      holdout: {
        ...unavailableCalibration("insufficient_samples_for_time_split"),
        samples: split.holdout.length,
        measured: holdoutSamples.length,
      },
      pfLift: {
        available: false,
        reason: "insufficient_samples_for_time_split",
        baseline: null,
        filtered: null,
        netPnlUsdDelta: null,
        avgPnlUsdDelta: null,
        winRateDelta: null,
        profitFactorLift: null,
        profitFactorLiftUnbounded: null,
      },
    };
  }
  if (holdoutSamples.length < options.minSamples) {
    const reason =
      holdoutSamples.length === 0 ? "unmeasured_judgments" : "insufficient_holdout_samples";
    return {
      ...baseReport,
      holdout: {
        ...unavailableCalibration(reason),
        samples: split.holdout.length,
        measured: holdoutSamples.length,
      },
      pfLift: computePfLift(question, holdoutSamples, options.minSamples, options.filterThreshold),
    };
  }
  const calibration = computeCalibration(
    holdoutSamples.map((sample) => ({ prediction: sample.prediction, outcome: sample.outcome })),
  );
  return {
    ...baseReport,
    holdout: {
      samples: split.holdout.length,
      measured: holdoutSamples.length,
      available: true,
      reason: null,
      brier: calibration.brier,
      baseBrier: calibration.baseBrier,
      brierSkill: calibration.brierSkill,
      ece: calibration.ece,
      positiveRate: calibration.positiveRate,
      meanPrediction: calibration.meanPrediction,
      reliability: calibration.reliability,
    },
    pfLift: computePfLift(question, holdoutSamples, options.minSamples, options.filterThreshold),
  };
}

interface SignalSplit {
  readonly train: number;
  readonly holdout: number;
  readonly purged: number;
  readonly holdoutPnls: readonly number[];
}

function splitSignalSnapshots(
  rows: readonly HoldoutSignalSnapshotRow[],
  splitAtMs: number | null,
): SignalSplit {
  if (splitAtMs === null) {
    return { train: 0, holdout: 0, purged: rows.length, holdoutPnls: [] };
  }
  let train = 0;
  let holdout = 0;
  let purged = 0;
  const holdoutPnls: number[] = [];
  for (const row of rows) {
    if (row.action !== "ENTER") {
      purged += 1;
    } else if (row.timestamp <= splitAtMs && row.outcomeRecordedAt <= splitAtMs) {
      train += 1;
    } else if (row.timestamp >= splitAtMs && row.outcomeRecordedAt > splitAtMs) {
      holdout += 1;
      holdoutPnls.push(row.pnlUsd);
    } else {
      purged += 1;
    }
  }
  return { train, holdout, purged, holdoutPnls };
}

function buildSignalBaseline(
  rows: readonly HoldoutSignalSnapshotRow[],
  splitAtMs: number | null,
  minSamples: number,
): HoldoutSignalBaseline {
  const split = splitSignalSnapshots(rows, splitAtMs);
  if (splitAtMs === null) {
    return {
      available: false,
      reason: "insufficient_samples_for_time_split",
      trainSamples: split.train,
      holdoutSamples: split.holdout,
      purgedSamples: split.purged,
      holdout: null,
    };
  }
  if (split.holdoutPnls.length < minSamples) {
    return {
      available: false,
      reason:
        split.holdoutPnls.length === 0
          ? "insufficient_signal_samples"
          : "insufficient_holdout_samples",
      trainSamples: split.train,
      holdoutSamples: split.holdout,
      purgedSamples: split.purged,
      holdout: null,
    };
  }
  return {
    available: true,
    reason: null,
    trainSamples: split.train,
    holdoutSamples: split.holdout,
    purgedSamples: split.purged,
    holdout: computeCohortMetrics(split.holdoutPnls),
  };
}

function questionFailures(report: HoldoutQuestionReport): readonly string[] {
  const failures: string[] = [];
  if (!report.holdout.available) {
    failures.push(`${report.question}:${report.holdout.reason ?? "unavailable"}`);
  }
  if (!report.pfLift.available) {
    failures.push(`${report.question}:pf_lift:${report.pfLift.reason ?? "unavailable"}`);
  }
  return failures;
}

function classifyCode(
  readable: boolean,
  splitAtMs: number | null,
  questions: readonly HoldoutQuestionReport[],
): string | null {
  if (!readable) return "source_unavailable";
  if (splitAtMs === null) return "insufficient_samples";
  const reasons = questions.flatMap((report) => [report.holdout.reason, report.pfLift.reason]);
  if (reasons.some((reason) => reason === "unmeasured_judgments")) return "unmeasured_judgments";
  return reasons.some((reason) => reason !== null) ? "insufficient_samples" : null;
}

function validateOptions(options: CalibrationHoldoutOptions): string | null {
  if (!Number.isFinite(options.minSamples) || options.minSamples < 1) {
    return "invalid_options:minSamples";
  }
  if (
    !Number.isFinite(options.filterThreshold) ||
    options.filterThreshold < 0 ||
    options.filterThreshold > 1
  ) {
    return "invalid_options:filterThreshold";
  }
  if (
    !Number.isFinite(options.trainFraction) ||
    options.trainFraction <= 0 ||
    options.trainFraction >= 1
  ) {
    return "invalid_options:trainFraction";
  }
  return null;
}

export function buildCalibrationHoldoutReport(
  source: HoldoutSource,
  options: CalibrationHoldoutOptions,
): CalibrationHoldoutReport {
  const optionFailure = validateOptions(options);
  const samples = source.readable ? buildClosedSamples(source) : [];
  const split = partitionSamples(samples, options);
  const questions: Record<HoldoutQuestion, HoldoutQuestionReport> = {
    depositPick: evaluateQuestion("depositPick", split, options),
    toxicFlow: evaluateQuestion("toxicFlow", split, options),
    recoveryHold: evaluateQuestion("recoveryHold", split, options),
    regimeStress: evaluateQuestion("regimeStress", split, options),
  };
  const signalBaseline = buildSignalBaseline(
    source.signalSnapshots,
    split.splitAtMs,
    options.minSamples,
  );
  const failures: string[] = [];
  if (optionFailure !== null) failures.push(optionFailure);
  if (!source.readable) failures.push(`source:${source.reason ?? "unavailable"}`);
  if (split.splitAtMs === null) failures.push("split:insufficient_samples_for_time_split");
  for (const question of HOLDOUT_QUESTIONS) failures.push(...questionFailures(questions[question]));
  if (!signalBaseline.available) {
    failures.push(`signal_baseline:${signalBaseline.reason ?? "unavailable"}`);
  }
  const calibrationReady = failures.length === 0;
  return {
    ok: calibrationReady,
    code:
      optionFailure !== null
        ? "invalid_options"
        : classifyCode(source.readable, split.splitAtMs, Object.values(questions)),
    generatedAt: new Date(options.nowMs).toISOString(),
    split: {
      method: split.method,
      splitAtMs: split.splitAtMs,
      trainFraction: options.trainFraction,
      trainSamples: split.train.length,
      holdoutSamples: split.holdout.length,
      purgedSamples: split.purged.length,
      totalClosedSamples: samples.length,
    },
    thresholds: {
      minSamples: options.minSamples,
      filterThreshold: options.filterThreshold,
      trainFraction: options.trainFraction,
    },
    sources: {
      readable: source.readable,
      reason: source.reason,
      missingTables: source.missingTables,
      closedPositions: source.closedPositions.length,
      liveClosedPositions: source.closedPositions.filter((p) => p.isLive).length,
      paperClosedPositions: source.closedPositions.filter((p) => !p.isLive).length,
      verdicts: source.verdicts.length,
      signalSnapshots: source.signalSnapshots.length,
      joinedSamples: samples.length,
    },
    questions,
    signalBaseline,
    calibrationReady,
    failures,
  };
}

// ─── Read-only SQLite loader ────────────────────────────────────────────────

const REQUIRED_HOLDOUT_TABLES = ["positions", "systemone_verdicts", "signal_snapshots"] as const;

interface MissingTableRow {
  readonly name: string;
}

function missingTablesOf(db: Database): readonly string[] {
  // SAFETY: sqlite_master returns a TEXT name column.
  const rows = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as readonly MissingTableRow[];
  const present = new Set(rows.map((row) => row.name));
  return REQUIRED_HOLDOUT_TABLES.filter((table) => !present.has(table));
}

function emptySource(
  readable: boolean,
  reason: string | null,
  missingTables: readonly string[],
): HoldoutSource {
  return {
    readable,
    reason,
    missingTables,
    closedPositions: [],
    verdicts: [],
    signalSnapshots: [],
  };
}

interface PositionDbRow {
  readonly position_id: string | null;
  readonly opened_at: number | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  readonly deposited_usd: number | null;
  readonly position_mode: string | null;
  readonly position_pubkey: string | null;
}

interface VerdictDbRow {
  readonly id: number | null;
  readonly timestamp: number | null;
  readonly position_id: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly contract_version: string | null;
  readonly judgments_json: string | null;
  readonly stress_score: number | null;
}

interface SignalDbRow {
  readonly id: number | null;
  readonly timestamp: number | null;
  readonly outcome_recorded_at: number | null;
  readonly outcome_pnl_usd: number | null;
  readonly action: string | null;
  readonly confidence: number | null;
  readonly fee_il_ratio: number | null;
  readonly volume_authenticity: number | null;
  readonly bin_utilization: number | null;
  readonly tvl_usd: number | null;
  readonly fee_il_known: number | null;
  readonly volume_auth_known: number | null;
  readonly bin_util_known: number | null;
  readonly position_mode: string | null;
}

function toFiniteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? Number(value) : null;
}

function mapClosedPositions(rows: readonly PositionDbRow[]): readonly HoldoutPositionRow[] {
  const out: HoldoutPositionRow[] = [];
  for (const row of rows) {
    const closedAt = toFiniteOrNull(row.closed_at);
    const realized = toFiniteOrNull(row.realized_pnl_usd);
    if (row.position_id === null || closedAt === null || realized === null) continue;
    out.push({
      positionId: String(row.position_id),
      openedAt: toFiniteOrNull(row.opened_at),
      closedAt,
      realizedPnlUsd: realized,
      depositedUsd: toFiniteOrNull(row.deposited_usd),
      positionMode: row.position_mode === null ? null : String(row.position_mode),
      isLive: row.position_pubkey !== null,
    });
  }
  return out;
}

function readClosedPositions(db: Database): readonly HoldoutPositionRow[] {
  // SAFETY: the SELECT projects exactly the PositionDbRow columns.
  const rows = db
    .query(
      `SELECT position_id, timestamp AS opened_at,
              COALESCE(closed_at, paper_exited_at) AS closed_at,
              realized_pnl_usd, deposited_usd, position_mode, position_pubkey
       FROM positions
       WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
       ORDER BY COALESCE(closed_at, paper_exited_at) ASC, position_id ASC`,
    )
    .all() as readonly PositionDbRow[];
  return mapClosedPositions(rows);
}

function mapVerdicts(rows: readonly VerdictDbRow[]): readonly HoldoutVerdictRow[] {
  return rows.map((row) => ({
    id: Number(row.id),
    timestamp: Number(row.timestamp),
    positionId: String(row.position_id),
    provider: String(row.provider),
    model: String(row.model),
    contractVersion: String(row.contract_version),
    judgmentsJson: row.judgments_json === null ? null : String(row.judgments_json),
    stressScore: toFiniteOrNull(row.stress_score),
  }));
}

function readVerdicts(db: Database): readonly HoldoutVerdictRow[] {
  // SAFETY: the SELECT projects exactly the VerdictDbRow columns.
  const rows = db
    .query(
      `SELECT id, timestamp, position_id, provider, model, contract_version,
              judgments_json, stress_score
       FROM systemone_verdicts
       WHERE failure IS NULL AND position_id IS NOT NULL
       ORDER BY id ASC`,
    )
    .all() as readonly VerdictDbRow[];
  return mapVerdicts(rows);
}

function mapSignalSnapshots(rows: readonly SignalDbRow[]): readonly HoldoutSignalSnapshotRow[] {
  const out: HoldoutSignalSnapshotRow[] = [];
  for (const row of rows) {
    const timestamp = toFiniteOrNull(row.timestamp);
    const outcomeRecordedAt = toFiniteOrNull(row.outcome_recorded_at);
    const pnlUsd = toFiniteOrNull(row.outcome_pnl_usd);
    if (timestamp === null || outcomeRecordedAt === null || pnlUsd === null) continue;
    out.push({
      id: Number(row.id),
      timestamp,
      outcomeRecordedAt,
      pnlUsd,
      action: String(row.action),
      confidence: Number(row.confidence),
      feeIlRatio: Number(row.fee_il_ratio),
      volumeAuthenticity: Number(row.volume_authenticity),
      binUtilization: Number(row.bin_utilization),
      tvlUsd: Number(row.tvl_usd),
      feeIlKnown: Number(row.fee_il_known ?? 0) === 1,
      volumeAuthKnown: Number(row.volume_auth_known ?? 0) === 1,
      binUtilKnown: Number(row.bin_util_known ?? 0) === 1,
      positionMode: row.position_mode === null ? null : String(row.position_mode),
    });
  }
  return out;
}

function readSignalSnapshots(db: Database): readonly HoldoutSignalSnapshotRow[] {
  // SAFETY: the SELECT projects exactly the SignalDbRow columns.
  const rows = db
    .query(
      `SELECT id, timestamp, outcome_recorded_at, outcome_pnl_usd, action, confidence,
              fee_il_ratio, volume_authenticity, bin_utilization, tvl_usd,
              fee_il_known, volume_auth_known, bin_util_known, position_mode
       FROM signal_snapshots
       WHERE outcome_pnl_usd IS NOT NULL AND outcome_recorded_at IS NOT NULL
       ORDER BY timestamp ASC, id ASC`,
    )
    .all() as readonly SignalDbRow[];
  return mapSignalSnapshots(rows);
}

export function loadCalibrationHoldoutSource(
  dbPath: string,
  deps: CalibrationHoldoutLedgerKernelDeps = {},
): HoldoutSource {
  const kernel = readCalibrationHoldoutLedgerKernel(dbPath, deps);
  if (kernel !== null) {
    const present = new Set(kernel.tables);
    const missingTables = REQUIRED_HOLDOUT_TABLES.filter((table) => !present.has(table));
    if (missingTables.length > 0) {
      return emptySource(false, `missing tables: ${missingTables.join(", ")}`, missingTables);
    }
    return {
      readable: true,
      reason: null,
      missingTables: [],
      closedPositions: mapClosedPositions(kernel.positions),
      verdicts: mapVerdicts(kernel.verdicts),
      signalSnapshots: mapSignalSnapshots(kernel.signalSnapshots),
    };
  }
  if (!existsSync(dbPath)) return emptySource(false, "database not found", []);
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch (error) {
    return emptySource(false, error instanceof Error ? error.message : "database open failed", []);
  }
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const missingTables = missingTablesOf(db);
    if (missingTables.length > 0) {
      return emptySource(false, `missing tables: ${missingTables.join(", ")}`, missingTables);
    }
    return {
      readable: true,
      reason: null,
      missingTables: [],
      closedPositions: readClosedPositions(db),
      verdicts: readVerdicts(db),
      signalSnapshots: readSignalSnapshots(db),
    };
  } catch (error) {
    return emptySource(false, error instanceof Error ? error.message : "database read failed", []);
  } finally {
    db.close();
  }
}
