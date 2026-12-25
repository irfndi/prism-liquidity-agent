/**
 * Bounded, deterministic autoresearch loop (#555 §1 / #498 M1).
 *
 * Offline walk-forward threshold search over a profile's entry-gate
 * thresholds (`MIN_FEE_IL_RATIO`, `VOLUME_AUTH_THRESHOLD`,
 * `MIN_BIN_UTILIZATION`, `CONFIDENCE_THRESHOLD`, `MIN_POOL_TVL_USD`) using
 * closed-position outcomes recorded in `signal_snapshots`.
 *
 * Anti-overfitting protocol:
 *   - candidates are generated from a bounded grid + seeded PRNG
 *     (`maxIterations` hard-capped), validated against the safety floors,
 *     then selected ONLY on an earlier train window and scored on a strictly
 *     later test fold (expanding-window walk-forward)
 *   - train samples whose outcome was recorded AFTER the test window starts
 *     are PURGED (no look-ahead: an outcome not yet known at the test start
 *     could not have informed selection)
 *   - every generated or supplied candidate is checked by
 *     `validateAutoresearchValues`: thresholds may only move STRICTER
 *     (>= shipped floor and >= profile baseline), safety switches cannot be
 *     disabled, values must satisfy the shared config validators/limits, and
 *     the volume-auth gate cannot exceed the Lean-pinned 0.85 ceiling
 *
 * The report is advisory: it never writes a profile and never promotes a
 * candidate (`autoApplied: false`, `profileWrites: []`).
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { KNOWN_CONFIG_KEYS, isEnvOnlyConfigKey } from "./config/fields.js";
import { numericLimitViolation } from "./config/limits.js";
import { parseConfigBoolean } from "./config/parse.js";
import { findDbConfigSpec, parseDbConfigValue } from "./db-config.js";

export type AutoresearchTunableKey =
  | "MIN_FEE_IL_RATIO"
  | "VOLUME_AUTH_THRESHOLD"
  | "MIN_BIN_UTILIZATION"
  | "CONFIDENCE_THRESHOLD"
  | "MIN_POOL_TVL_USD";

export const AUTORESEARCH_TUNABLE_KEYS: readonly AutoresearchTunableKey[] = [
  "MIN_FEE_IL_RATIO",
  "VOLUME_AUTH_THRESHOLD",
  "MIN_BIN_UTILIZATION",
  "CONFIDENCE_THRESHOLD",
  "MIN_POOL_TVL_USD",
];

export const AUTORESEARCH_DEFAULT_SEED = 42;
export const AUTORESEARCH_DEFAULT_MAX_ITERATIONS = 32;
const AUTORESEARCH_MAX_ITERATIONS = 256;
export const AUTORESEARCH_DEFAULT_WINDOWS = 3;
const AUTORESEARCH_MAX_WINDOWS = 8;
export const AUTORESEARCH_DEFAULT_MIN_WINDOW_SAMPLES = 10;
export const AUTORESEARCH_DEFAULT_MIN_TOTAL_SAMPLES = 20;

interface TunableSpec {
  readonly key: AutoresearchTunableKey;
  readonly absoluteFloor: number;
  readonly ceiling: number;
  readonly multipliers: readonly number[];
}

const TUNABLE_SPECS: Readonly<Record<AutoresearchTunableKey, TunableSpec>> = {
  MIN_FEE_IL_RATIO: {
    key: "MIN_FEE_IL_RATIO",
    absoluteFloor: 1.2,
    ceiling: 3.0,
    multipliers: [1, 1.1, 1.25, 1.5, 2],
  },
  VOLUME_AUTH_THRESHOLD: {
    key: "VOLUME_AUTH_THRESHOLD",
    absoluteFloor: 0.7,
    ceiling: 0.85,
    multipliers: [1, 1.05, 1.1, 1.2],
  },
  MIN_BIN_UTILIZATION: {
    key: "MIN_BIN_UTILIZATION",
    absoluteFloor: 0.3,
    ceiling: 0.8,
    multipliers: [1, 1.1, 1.25, 1.5, 2],
  },
  CONFIDENCE_THRESHOLD: {
    key: "CONFIDENCE_THRESHOLD",
    absoluteFloor: 0.65,
    ceiling: 1,
    multipliers: [1, 1.05, 1.1, 1.2],
  },
  MIN_POOL_TVL_USD: {
    key: "MIN_POOL_TVL_USD",
    absoluteFloor: 50_000,
    ceiling: 10_000_000,
    multipliers: [1, 1.25, 1.5, 2, 3],
  },
};

const SAFETY_SWITCH_KEYS: readonly string[] = [
  "PAPER_TRADING",
  "IL_PROTECTION_ENABLED",
  "POOL_PNL_KILL_SWITCH_ENABLED",
  "EXIT_IMPACT_ENABLED",
];

const KNOWN_KEY_SET = new Set(KNOWN_CONFIG_KEYS);

interface CandidateViolation {
  readonly rule: string;
  readonly key: string | null;
  readonly detail: string;
}

interface AutoresearchChange {
  readonly key: AutoresearchTunableKey;
  readonly from: number;
  readonly to: number;
}

interface AutoresearchCandidate {
  readonly id: string;
  readonly values: Readonly<Record<AutoresearchTunableKey, number>>;
  readonly changes: readonly AutoresearchChange[];
}

export interface AutoresearchBaseline {
  readonly ok: boolean;
  readonly values: Readonly<Record<AutoresearchTunableKey, number>>;
  readonly violations: readonly CandidateViolation[];
}

interface AutoresearchValidationResult {
  readonly ok: boolean;
  readonly violations: readonly CandidateViolation[];
  readonly candidate: AutoresearchCandidate | null;
}

function finiteNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function roundValue(value: number): number {
  return Number(value.toFixed(6));
}

function formatValue(value: number): string {
  return String(roundValue(value));
}

function booleanIsFalse(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return parseConfigBoolean(raw) === false;
}

function candidateIdOf(changes: readonly AutoresearchChange[]): string {
  if (changes.length === 0) return "baseline";
  return [...changes]
    .sort(
      (a, b) => AUTORESEARCH_TUNABLE_KEYS.indexOf(a.key) - AUTORESEARCH_TUNABLE_KEYS.indexOf(b.key),
    )
    .map((change) => `${change.key}=${formatValue(change.to)}`)
    .join(";");
}

function validateBaselineProfileKeys(
  profileValues: ReadonlyMap<string, string>,
): readonly CandidateViolation[] {
  const violations: CandidateViolation[] = [];
  for (const [key, value] of profileValues) {
    if (isEnvOnlyConfigKey(key)) {
      violations.push({
        rule: "env_only_key",
        key,
        detail: `${key} belongs in .env, not a profile`,
      });
    } else if (!KNOWN_KEY_SET.has(key)) {
      violations.push({ rule: "unknown_key", key, detail: `${key} is not a known config key` });
    }
    if (SAFETY_SWITCH_KEYS.includes(key) && booleanIsFalse(value)) {
      violations.push({
        rule: "safety_switch_disabled",
        key,
        detail: `${key}=${value} would disable a safety switch`,
      });
    }
  }
  return violations;
}

function baselineTunableValue(
  profileValues: ReadonlyMap<string, string>,
  spec: TunableSpec,
  violations: CandidateViolation[],
): number {
  const raw = profileValues.get(spec.key);
  const parsed = finiteNumber(raw);
  if (raw !== undefined && parsed === null) {
    violations.push({
      rule: "invalid_baseline_value",
      key: spec.key,
      detail: `${spec.key}=${raw} is not a finite number`,
    });
    return spec.absoluteFloor;
  }
  const value = parsed ?? spec.absoluteFloor;
  if (value < spec.absoluteFloor) {
    violations.push({
      rule: "safety_floor_relaxed",
      key: spec.key,
      detail: `baseline ${spec.key}=${formatValue(value)} is below the shipped floor ${spec.absoluteFloor}`,
    });
  }
  if (value > spec.ceiling) {
    violations.push({
      rule: "constraint_ceiling_exceeded",
      key: spec.key,
      detail: `baseline ${spec.key}=${formatValue(value)} exceeds ceiling ${spec.ceiling}`,
    });
  }
  return value;
}

function tunableSpecFor(key: string): TunableSpec | null {
  for (const tunableKey of AUTORESEARCH_TUNABLE_KEYS) {
    if (tunableKey === key) return TUNABLE_SPECS[tunableKey];
  }
  return null;
}

export function resolveAutoresearchBaseline(
  profileValues: ReadonlyMap<string, string>,
): AutoresearchBaseline {
  const violations = [...validateBaselineProfileKeys(profileValues)];
  const values: Record<AutoresearchTunableKey, number> = {
    MIN_FEE_IL_RATIO: baselineTunableValue(
      profileValues,
      TUNABLE_SPECS.MIN_FEE_IL_RATIO,
      violations,
    ),
    VOLUME_AUTH_THRESHOLD: baselineTunableValue(
      profileValues,
      TUNABLE_SPECS.VOLUME_AUTH_THRESHOLD,
      violations,
    ),
    MIN_BIN_UTILIZATION: baselineTunableValue(
      profileValues,
      TUNABLE_SPECS.MIN_BIN_UTILIZATION,
      violations,
    ),
    CONFIDENCE_THRESHOLD: baselineTunableValue(
      profileValues,
      TUNABLE_SPECS.CONFIDENCE_THRESHOLD,
      violations,
    ),
    MIN_POOL_TVL_USD: baselineTunableValue(
      profileValues,
      TUNABLE_SPECS.MIN_POOL_TVL_USD,
      violations,
    ),
  };
  return { ok: violations.length === 0, values, violations };
}

function validateTunableChange(
  spec: TunableSpec,
  baselineValue: number,
  candidateValue: number,
): readonly CandidateViolation[] {
  const violations: CandidateViolation[] = [];
  if (candidateValue < baselineValue || candidateValue < spec.absoluteFloor) {
    violations.push({
      rule: "safety_floor_relaxed",
      key: spec.key,
      detail: `${spec.key} ${formatValue(baselineValue)} -> ${formatValue(candidateValue)} relaxes the safety floor ${Math.max(baselineValue, spec.absoluteFloor)}`,
    });
  }
  if (candidateValue > spec.ceiling) {
    violations.push({
      rule: "constraint_ceiling_exceeded",
      key: spec.key,
      detail: `${spec.key}=${formatValue(candidateValue)} exceeds ceiling ${spec.ceiling}`,
    });
  }
  const limitViolation = numericLimitViolation(spec.key, candidateValue);
  if (limitViolation !== null) {
    violations.push({
      rule: "config_limit",
      key: spec.key,
      detail: `${spec.key}: ${limitViolation}`,
    });
  }
  const dbSpec = findDbConfigSpec(spec.key);
  if (dbSpec !== undefined) {
    const parsed = parseDbConfigValue(dbSpec, String(candidateValue));
    if (parsed === null || Number(parsed) !== candidateValue) {
      violations.push({
        rule: "config_validator_rejected",
        key: spec.key,
        detail: `${spec.key}=${formatValue(candidateValue)} rejected by the config validator`,
      });
    }
  }
  return violations;
}

function validateProposedEntry(
  key: string,
  rawValue: string,
  baseline: AutoresearchBaseline,
  baselineValues: ReadonlyMap<string, string>,
  violations: CandidateViolation[],
): AutoresearchChange | null {
  const spec = tunableSpecFor(key);
  if (spec === null) {
    const baselineRaw = baselineValues.get(key);
    if (baselineRaw !== undefined && rawValue.trim() === baselineRaw.trim()) return null;
    if (SAFETY_SWITCH_KEYS.includes(key) && booleanIsFalse(rawValue)) {
      violations.push({
        rule: "safety_switch_disabled",
        key,
        detail: `${key}=${rawValue} would disable a safety switch`,
      });
    } else if (!KNOWN_KEY_SET.has(key)) {
      violations.push({ rule: "unknown_key", key, detail: `${key} is not a known config key` });
    } else {
      violations.push({
        rule: "untunable_key",
        key,
        detail: `${key} is not in the bounded autoresearch search space`,
      });
    }
    return null;
  }
  const parsed = finiteNumber(rawValue);
  if (parsed === null) {
    violations.push({
      rule: "invalid_value",
      key,
      detail: `${key}=${rawValue} is not a finite number`,
    });
    return null;
  }
  const from = baseline.values[spec.key];
  if (parsed === from) return null;
  violations.push(...validateTunableChange(spec, from, parsed));
  return { key: spec.key, from, to: roundValue(parsed) };
}

function validateAutoresearchValues(
  baselineValues: ReadonlyMap<string, string>,
  proposedValues: ReadonlyMap<string, string>,
): AutoresearchValidationResult {
  const baseline = resolveAutoresearchBaseline(baselineValues);
  const violations: CandidateViolation[] = [...baseline.violations];
  const changes: AutoresearchChange[] = [];
  for (const [key, rawValue] of proposedValues) {
    const change = validateProposedEntry(key, rawValue, baseline, baselineValues, violations);
    if (change !== null) changes.push(change);
  }
  if (violations.length > 0) return { ok: false, violations, candidate: null };
  const sortedChanges = [...changes].sort(
    (a, b) => AUTORESEARCH_TUNABLE_KEYS.indexOf(a.key) - AUTORESEARCH_TUNABLE_KEYS.indexOf(b.key),
  );
  const values = { ...baseline.values };
  for (const change of sortedChanges) values[change.key] = change.to;
  return {
    ok: true,
    violations: [],
    candidate: {
      id: candidateIdOf(sortedChanges),
      values,
      changes: sortedChanges,
    },
  };
}

function createAutoresearchRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function candidateGridFor(spec: TunableSpec, baselineValue: number): readonly number[] {
  const values: number[] = [];
  for (const multiplier of spec.multipliers) {
    const value = roundValue(baselineValue * multiplier);
    if (value <= baselineValue) continue;
    if (value < spec.absoluteFloor || value > spec.ceiling) continue;
    if (!values.includes(value)) values.push(value);
  }
  return values;
}

function patchMapFor(changes: readonly AutoresearchChange[]): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const change of changes) map.set(change.key, String(change.to));
  return map;
}

function candidateFromPatch(
  baselineValues: ReadonlyMap<string, string>,
  patch: ReadonlyMap<string, string>,
): AutoresearchValidationResult {
  const proposed = new Map(baselineValues);
  for (const [key, value] of patch) proposed.set(key, value);
  return validateAutoresearchValues(baselineValues, proposed);
}

interface AutoresearchGeneration {
  readonly baseline: AutoresearchBaseline;
  readonly candidates: readonly AutoresearchCandidate[];
  readonly rejected: readonly {
    readonly id: string;
    readonly violations: readonly CandidateViolation[];
  }[];
  readonly iterations: number;
}

function singleKeyCandidates(
  baselineValues: ReadonlyMap<string, string>,
  baseline: AutoresearchBaseline,
  seen: Set<string>,
  candidates: AutoresearchCandidate[],
  limit: number,
): void {
  for (const key of AUTORESEARCH_TUNABLE_KEYS) {
    if (candidates.length >= limit) return;
    const spec = TUNABLE_SPECS[key];
    const from = baseline.values[key];
    for (const value of candidateGridFor(spec, from)) {
      if (candidates.length >= limit) return;
      const change: AutoresearchChange = { key, from, to: value };
      const result = candidateFromPatch(baselineValues, patchMapFor([change]));
      if (!result.ok || result.candidate === null) continue;
      if (seen.has(result.candidate.id)) continue;
      seen.add(result.candidate.id);
      candidates.push(result.candidate);
    }
  }
}

function randomCandidatePatch(
  baseline: AutoresearchBaseline,
  random: () => number,
): ReadonlyMap<string, string> | null {
  const patch = new Map<string, string>();
  for (const key of AUTORESEARCH_TUNABLE_KEYS) {
    if (random() >= 0.45) continue;
    const spec = TUNABLE_SPECS[key];
    const grid = candidateGridFor(spec, baseline.values[key]);
    if (grid.length === 0) continue;
    const index = Math.min(grid.length - 1, Math.floor(random() * grid.length));
    const value = grid[index];
    if (value !== undefined) patch.set(key, String(value));
  }
  return patch.size === 0 ? null : patch;
}

function generateAutoresearchCandidates(input: {
  readonly baselineValues: ReadonlyMap<string, string>;
  readonly seed: number;
  readonly maxIterations: number;
}): AutoresearchGeneration {
  const baseline = resolveAutoresearchBaseline(input.baselineValues);
  const maxIterations = Math.max(
    1,
    Math.min(AUTORESEARCH_MAX_ITERATIONS, Math.floor(input.maxIterations)),
  );
  if (!baseline.ok) {
    return { baseline, candidates: [], rejected: [], iterations: 0 };
  }
  const baselineCandidate: AutoresearchCandidate = {
    id: "baseline",
    values: baseline.values,
    changes: [],
  };
  const candidates: AutoresearchCandidate[] = [baselineCandidate];
  const rejected: { id: string; violations: readonly CandidateViolation[] }[] = [];
  const seen = new Set<string>([baselineCandidate.id]);
  singleKeyCandidates(input.baselineValues, baseline, seen, candidates, maxIterations);
  const random = createAutoresearchRandom(input.seed);
  let attempts = 0;
  while (candidates.length < maxIterations && attempts < maxIterations * 8) {
    attempts += 1;
    const patch = randomCandidatePatch(baseline, random);
    if (patch === null) continue;
    const result = candidateFromPatch(input.baselineValues, patch);
    if (!result.ok || result.candidate === null) {
      rejected.push({ id: `random-${attempts}`, violations: result.violations });
      continue;
    }
    if (seen.has(result.candidate.id)) continue;
    seen.add(result.candidate.id);
    candidates.push(result.candidate);
  }
  const bounded = candidates.slice(0, maxIterations);
  return {
    baseline,
    candidates: bounded,
    rejected,
    iterations: bounded.length,
  };
}

export interface AutoresearchSample {
  readonly id: number;
  readonly timestamp: number;
  readonly outcomeRecordedAt: number;
  readonly pnlUsd: number;
  readonly feeIlRatio: number;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
  readonly confidence: number;
  readonly tvlUsd: number;
  readonly feeIlKnown: boolean;
  readonly volumeAuthKnown: boolean;
  readonly binUtilKnown: boolean;
}

export interface AutoresearchSource {
  readonly readable: boolean;
  readonly reason: string | null;
  readonly missingTables: readonly string[];
  readonly samples: readonly AutoresearchSample[];
}

interface AutoresearchMetrics {
  readonly count: number;
  readonly netPnlUsd: number;
  readonly grossWinsUsd: number;
  readonly grossLossesUsd: number;
  readonly profitFactor: number | null;
  readonly profitFactorUnbounded: boolean;
  readonly winRate: number | null;
  readonly avgPnlUsd: number | null;
}

export interface AutoresearchOptions {
  readonly seed: number;
  readonly maxIterations: number;
  readonly windows: number;
  readonly minWindowSamples: number;
  readonly minTotalSamples: number;
  readonly nowMs: number;
}

interface AutoresearchProposedCandidate {
  readonly id: string;
  readonly proposedValues: ReadonlyMap<string, string>;
}

interface AutoresearchFoldResult {
  readonly fold: number;
  readonly testStartMs: number;
  readonly testEndMs: number | null;
  readonly trainSampleCount: number;
  readonly purgedTrainSampleCount: number;
  readonly testSampleCount: number;
  readonly selectedCandidateId: string | null;
  readonly selectedValues: Readonly<Record<AutoresearchTunableKey, number>> | null;
  readonly trainMetrics: AutoresearchMetrics | null;
  readonly testMetrics: AutoresearchMetrics | null;
  readonly baselineTestMetrics: AutoresearchMetrics | null;
  readonly testNetPnlUsdDelta: number | null;
  readonly testProfitFactorDelta: number | null;
  readonly testProfitFactorDeltaUnbounded: "positive" | "negative" | null;
}

export interface AutoresearchReport {
  readonly ok: boolean;
  readonly code: string | null;
  readonly generatedAt: string;
  readonly seed: number;
  readonly maxIterations: number;
  readonly windows: number;
  readonly minWindowSamples: number;
  readonly minTotalSamples: number;
  readonly source: {
    readonly readable: boolean;
    readonly reason: string | null;
    readonly totalSamples: number;
    readonly eligibleSamples: number;
    readonly excludedUnknownProvenance: number;
  };
  readonly baseline: {
    readonly values: Readonly<Record<AutoresearchTunableKey, number>>;
    readonly metricsAll: AutoresearchMetrics | null;
  };
  readonly candidates: {
    readonly generated: number;
    readonly evaluated: number;
    readonly rejected: readonly {
      readonly id: string;
      readonly violations: readonly CandidateViolation[];
    }[];
  };
  readonly folds: readonly AutoresearchFoldResult[];
  readonly outOfSample: {
    readonly selectedCandidateIds: readonly string[];
    readonly selectedMetrics: AutoresearchMetrics | null;
    readonly baselineMetrics: AutoresearchMetrics | null;
    readonly netPnlUsdDelta: number | null;
    readonly profitFactorDelta: number | null;
    readonly profitFactorDeltaUnbounded: "positive" | "negative" | null;
    readonly beatsBaseline: boolean;
  };
  readonly recommendation: {
    readonly candidateId: string;
    readonly changes: readonly AutoresearchChange[];
    readonly reason: string;
  } | null;
  readonly recommendationReason: string | null;
  readonly failures: readonly string[];
  readonly autoApplied: false;
  readonly profileWrites: readonly string[];
}

function meanOf(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function metricsFromPnls(pnls: readonly number[]): AutoresearchMetrics {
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

function comparableProfitFactor(metrics: AutoresearchMetrics | null): number {
  if (metrics === null || metrics.count === 0) return 0;
  if (metrics.grossLossesUsd > 0) return metrics.grossWinsUsd / metrics.grossLossesUsd;
  return metrics.grossWinsUsd > 0 ? Number.POSITIVE_INFINITY : 0;
}

interface ProfitFactorDeltaResult {
  readonly value: number | null;
  readonly unbounded: "positive" | "negative" | null;
}

function profitFactorDelta(
  candidate: AutoresearchMetrics | null,
  baseline: AutoresearchMetrics | null,
): ProfitFactorDeltaResult {
  if (candidate === null || baseline === null) return { value: null, unbounded: null };
  const c = comparableProfitFactor(candidate);
  const b = comparableProfitFactor(baseline);
  if (Number.isFinite(c) && Number.isFinite(b)) return { value: c - b, unbounded: null };
  if (c === b) return { value: 0, unbounded: null };
  if (c === Number.POSITIVE_INFINITY) return { value: null, unbounded: "positive" };
  return { value: null, unbounded: "negative" };
}

function samplePassesCandidate(
  sample: AutoresearchSample,
  values: Readonly<Record<AutoresearchTunableKey, number>>,
): boolean {
  return (
    sample.feeIlRatio >= values.MIN_FEE_IL_RATIO &&
    sample.volumeAuthenticity >= values.VOLUME_AUTH_THRESHOLD &&
    sample.binUtilization >= values.MIN_BIN_UTILIZATION &&
    sample.confidence >= values.CONFIDENCE_THRESHOLD &&
    sample.tvlUsd >= values.MIN_POOL_TVL_USD
  );
}

function filteredSamples(
  values: Readonly<Record<AutoresearchTunableKey, number>>,
  samples: readonly AutoresearchSample[],
): readonly AutoresearchSample[] {
  return samples.filter((sample) => samplePassesCandidate(sample, values));
}

function metricsForCandidate(
  values: Readonly<Record<AutoresearchTunableKey, number>>,
  samples: readonly AutoresearchSample[],
): AutoresearchMetrics {
  return metricsFromPnls(filteredSamples(values, samples).map((sample) => sample.pnlUsd));
}

function isBetterCandidate(
  a: AutoresearchMetrics,
  aCandidate: AutoresearchCandidate,
  b: AutoresearchMetrics,
  bCandidate: AutoresearchCandidate,
): boolean {
  const pfA = comparableProfitFactor(a);
  const pfB = comparableProfitFactor(b);
  if (pfA !== pfB) return pfA > pfB;
  if (a.netPnlUsd !== b.netPnlUsd) return a.netPnlUsd > b.netPnlUsd;
  const avgA = a.avgPnlUsd ?? Number.NEGATIVE_INFINITY;
  const avgB = b.avgPnlUsd ?? Number.NEGATIVE_INFINITY;
  if (avgA !== avgB) return avgA > avgB;
  if (aCandidate.changes.length !== bCandidate.changes.length) {
    return aCandidate.changes.length < bCandidate.changes.length;
  }
  return aCandidate.id < bCandidate.id;
}

function selectCandidateOnTrain(
  candidates: readonly AutoresearchCandidate[],
  trainSamples: readonly AutoresearchSample[],
  minWindowSamples: number,
): { readonly candidate: AutoresearchCandidate; readonly metrics: AutoresearchMetrics } | null {
  let best: { candidate: AutoresearchCandidate; metrics: AutoresearchMetrics } | null = null;
  for (const candidate of candidates) {
    const metrics = metricsForCandidate(candidate.values, trainSamples);
    if (metrics.count < minWindowSamples) continue;
    if (best === null || isBetterCandidate(metrics, candidate, best.metrics, best.candidate)) {
      best = { candidate, metrics };
    }
  }
  return best;
}

function optionFailureSeed(options: AutoresearchOptions): string | null {
  if (!Number.isFinite(options.seed) || !Number.isInteger(options.seed))
    return "invalid_options:seed";
  return null;
}

function optionFailureIterations(options: AutoresearchOptions): string | null {
  if (
    !Number.isFinite(options.maxIterations) ||
    !Number.isInteger(options.maxIterations) ||
    options.maxIterations < 1 ||
    options.maxIterations > AUTORESEARCH_MAX_ITERATIONS
  ) {
    return "invalid_options:maxIterations";
  }
  return null;
}

function optionFailureWindows(options: AutoresearchOptions): string | null {
  if (
    !Number.isFinite(options.windows) ||
    !Number.isInteger(options.windows) ||
    options.windows < 2 ||
    options.windows > AUTORESEARCH_MAX_WINDOWS
  ) {
    return "invalid_options:windows";
  }
  return null;
}

function optionFailureFloors(options: AutoresearchOptions): string | null {
  if (!Number.isFinite(options.minWindowSamples) || options.minWindowSamples < 1) {
    return "invalid_options:minWindowSamples";
  }
  if (!Number.isFinite(options.minTotalSamples) || options.minTotalSamples < 1) {
    return "invalid_options:minTotalSamples";
  }
  return null;
}

function validateOptions(options: AutoresearchOptions): string | null {
  const failures = [
    optionFailureSeed(options),
    optionFailureIterations(options),
    optionFailureWindows(options),
    optionFailureFloors(options),
  ];
  return failures.find((failure) => failure !== null) ?? null;
}

function finiteSample(sample: AutoresearchSample): boolean {
  const numbers = [
    sample.timestamp,
    sample.outcomeRecordedAt,
    sample.pnlUsd,
    sample.feeIlRatio,
    sample.volumeAuthenticity,
    sample.binUtilization,
    sample.confidence,
    sample.tvlUsd,
  ];
  return numbers.every((value) => Number.isFinite(value));
}

interface PreparedSamples {
  readonly eligible: readonly AutoresearchSample[];
  readonly total: number;
  readonly excludedUnknownProvenance: number;
}

function prepareSamples(samples: readonly AutoresearchSample[]): PreparedSamples {
  const valid = samples.filter(finiteSample);
  const eligible = valid
    .filter((sample) => sample.feeIlKnown && sample.volumeAuthKnown && sample.binUtilKnown)
    .sort((a, b) => (a.timestamp !== b.timestamp ? a.timestamp - b.timestamp : a.id - b.id));
  return {
    eligible,
    total: samples.length,
    excludedUnknownProvenance: valid.length - eligible.length,
  };
}

function uniqueTimestamps(samples: readonly AutoresearchSample[]): readonly number[] {
  return [...new Set(samples.map((sample) => sample.timestamp))].sort((a, b) => a - b);
}

function foldStarts(timestamps: readonly number[], windows: number): readonly number[] | null {
  if (timestamps.length < windows) return null;
  const starts: number[] = [];
  for (let index = 0; index < windows; index += 1) {
    const at = Math.floor((index * timestamps.length) / windows);
    const start = timestamps[at];
    if (start === undefined) return null;
    if (starts.length > 0 && start <= starts[starts.length - 1]!) return null;
    starts.push(start);
  }
  return starts;
}

interface FoldInternal {
  readonly result: AutoresearchFoldResult;
  readonly selectedPnls: readonly number[];
  readonly baselinePnls: readonly number[];
}

function evaluateFold(input: {
  readonly fold: number;
  readonly testStartMs: number;
  readonly testEndMs: number | null;
  readonly eligible: readonly AutoresearchSample[];
  readonly candidates: readonly AutoresearchCandidate[];
  readonly baselineValues: Readonly<Record<AutoresearchTunableKey, number>>;
  readonly minWindowSamples: number;
}): FoldInternal | null {
  const train = input.eligible.filter(
    (sample) =>
      sample.timestamp < input.testStartMs && sample.outcomeRecordedAt <= input.testStartMs,
  );
  const purgedTrain = input.eligible.filter(
    (sample) =>
      sample.timestamp < input.testStartMs && sample.outcomeRecordedAt > input.testStartMs,
  );
  const test = input.eligible.filter(
    (sample) =>
      sample.timestamp >= input.testStartMs &&
      (input.testEndMs === null || sample.timestamp < input.testEndMs),
  );
  const selected = selectCandidateOnTrain(input.candidates, train, input.minWindowSamples);
  const testMetrics =
    selected === null ? null : metricsForCandidate(selected.candidate.values, test);
  const baselineTestMetrics = metricsForCandidate(input.baselineValues, test);
  const selectedPnls =
    selected === null
      ? []
      : filteredSamples(selected.candidate.values, test).map((sample) => sample.pnlUsd);
  const baselinePnls = filteredSamples(input.baselineValues, test).map((sample) => sample.pnlUsd);
  const pfDelta = profitFactorDelta(testMetrics, baselineTestMetrics);
  const result: AutoresearchFoldResult = {
    fold: input.fold,
    testStartMs: input.testStartMs,
    testEndMs: input.testEndMs,
    trainSampleCount: train.length,
    purgedTrainSampleCount: purgedTrain.length,
    testSampleCount: test.length,
    selectedCandidateId: selected?.candidate.id ?? null,
    selectedValues: selected?.candidate.values ?? null,
    trainMetrics: selected?.metrics ?? null,
    testMetrics,
    baselineTestMetrics,
    testNetPnlUsdDelta:
      testMetrics !== null ? testMetrics.netPnlUsd - baselineTestMetrics.netPnlUsd : null,
    testProfitFactorDelta: pfDelta.value,
    testProfitFactorDeltaUnbounded: pfDelta.unbounded,
  };
  return { result, selectedPnls, baselinePnls };
}

function foldHasEnoughSamples(fold: FoldInternal, minWindowSamples: number): boolean {
  return (
    fold.result.trainSampleCount >= minWindowSamples &&
    fold.result.testSampleCount >= minWindowSamples &&
    fold.result.selectedCandidateId !== null
  );
}

function pickMostFrequentId(folds: readonly AutoresearchFoldResult[]): string | null {
  const counts = new Map<string, number>();
  for (const fold of folds) {
    if (fold.selectedCandidateId === null) continue;
    counts.set(fold.selectedCandidateId, (counts.get(fold.selectedCandidateId) ?? 0) + 1);
  }
  let bestId: string | null = null;
  let bestCount = 0;
  for (const [id, count] of [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (count > bestCount) {
      bestId = id;
      bestCount = count;
    }
  }
  return bestId;
}

interface RecommendationResolution {
  readonly recommendation: AutoresearchReport["recommendation"];
  readonly reason: string | null;
}

function recommendationFor(
  selectedId: string | null,
  candidates: readonly AutoresearchCandidate[],
  beatsBaseline: boolean,
): RecommendationResolution {
  if (selectedId === null) return { recommendation: null, reason: "no_candidate_selected" };
  if (selectedId === "baseline") return { recommendation: null, reason: "baseline_retained" };
  if (!beatsBaseline) return { recommendation: null, reason: "no_out_of_sample_improvement" };
  const candidate = candidates.find((entry) => entry.id === selectedId);
  if (candidate === undefined || candidate.changes.length === 0) {
    return { recommendation: null, reason: "baseline_retained" };
  }
  return {
    recommendation: {
      candidateId: candidate.id,
      changes: candidate.changes,
      reason: "out_of_sample_improvement",
    },
    reason: "out_of_sample_improvement",
  };
}

interface ExtraCandidatesResult {
  readonly candidates: readonly AutoresearchCandidate[];
  readonly rejected: readonly {
    readonly id: string;
    readonly violations: readonly CandidateViolation[];
  }[];
}

function extraCandidatesFor(
  baselineValues: ReadonlyMap<string, string>,
  extras: readonly AutoresearchProposedCandidate[] | undefined,
): ExtraCandidatesResult {
  const candidates: AutoresearchCandidate[] = [];
  const rejected: { id: string; violations: readonly CandidateViolation[] }[] = [];
  if (extras === undefined) return { candidates, rejected };
  for (const extra of extras) {
    const result = candidateFromPatch(baselineValues, extra.proposedValues);
    if (!result.ok || result.candidate === null) {
      rejected.push({ id: extra.id, violations: result.violations });
    } else {
      candidates.push(result.candidate);
    }
  }
  return { candidates, rejected };
}

interface FailureReportInput {
  readonly options: AutoresearchOptions;
  readonly sourceReadable: boolean;
  readonly sourceReason: string | null;
  readonly baseline: AutoresearchBaseline;
  readonly baselineMetricsAll: AutoresearchMetrics | null;
  readonly prepared: PreparedSamples;
}

function buildReportFailure(
  input: FailureReportInput,
  code: string,
  failures: readonly string[],
): AutoresearchReport {
  return {
    ok: false,
    code,
    generatedAt: new Date(input.options.nowMs).toISOString(),
    seed: input.options.seed,
    maxIterations: input.options.maxIterations,
    windows: input.options.windows,
    minWindowSamples: input.options.minWindowSamples,
    minTotalSamples: input.options.minTotalSamples,
    source: {
      readable: input.sourceReadable,
      reason: input.sourceReason,
      totalSamples: input.prepared.total,
      eligibleSamples: input.prepared.eligible.length,
      excludedUnknownProvenance: input.prepared.excludedUnknownProvenance,
    },
    baseline: { values: input.baseline.values, metricsAll: input.baselineMetricsAll },
    candidates: { generated: 0, evaluated: 0, rejected: [] },
    folds: [],
    outOfSample: {
      selectedCandidateIds: [],
      selectedMetrics: null,
      baselineMetrics: null,
      netPnlUsdDelta: null,
      profitFactorDelta: null,
      profitFactorDeltaUnbounded: null,
      beatsBaseline: false,
    },
    recommendation: null,
    recommendationReason: null,
    failures,
    autoApplied: false,
    profileWrites: [],
  };
}

interface EarlyFailure {
  readonly code: string;
  readonly failures: readonly string[];
}

function earlyFailure(
  input: RunAutoresearchInput,
  source: AutoresearchSource,
  baseline: AutoresearchBaseline,
  prepared: PreparedSamples,
): EarlyFailure | null {
  if (!source.readable) {
    return {
      code: "source_unavailable",
      failures: [`source:${source.reason ?? "unavailable"}`],
    };
  }
  const optionFailure = validateOptions(input.options);
  if (optionFailure !== null) return { code: "invalid_options", failures: [optionFailure] };
  if (!baseline.ok) {
    return {
      code: "invalid_baseline",
      failures: baseline.violations.map(
        (violation) => `baseline:${violation.rule}:${violation.key ?? "profile"}`,
      ),
    };
  }
  if (prepared.eligible.length < input.options.minTotalSamples) {
    return {
      code: "insufficient_samples",
      failures: [`samples:${prepared.eligible.length}<${input.options.minTotalSamples}`],
    };
  }
  return null;
}

interface CandidatePool {
  readonly generated: number;
  readonly candidates: readonly AutoresearchCandidate[];
  readonly rejected: readonly {
    readonly id: string;
    readonly violations: readonly CandidateViolation[];
  }[];
}

function buildCandidatePool(input: RunAutoresearchInput): CandidatePool {
  const generation = generateAutoresearchCandidates({
    baselineValues: input.baselineValues,
    seed: input.options.seed,
    maxIterations: input.options.maxIterations,
  });
  const extras = extraCandidatesFor(input.baselineValues, input.extraCandidates);
  const seenIds = new Set(generation.candidates.map((candidate) => candidate.id));
  const candidates: AutoresearchCandidate[] = [...generation.candidates];
  for (const extra of extras.candidates) {
    if (seenIds.has(extra.id)) continue;
    seenIds.add(extra.id);
    candidates.push(extra);
  }
  return {
    generated: generation.candidates.length,
    candidates,
    rejected: [...generation.rejected, ...extras.rejected],
  };
}

interface FoldRun {
  readonly folds: readonly FoldInternal[];
  readonly failures: readonly string[];
}

function runFolds(
  input: RunAutoresearchInput,
  baseline: AutoresearchBaseline,
  prepared: PreparedSamples,
  starts: readonly number[],
  candidates: readonly AutoresearchCandidate[],
): FoldRun {
  const folds: FoldInternal[] = [];
  const failures: string[] = [];
  for (let fold = 1; fold < input.options.windows; fold += 1) {
    const testStartMs = starts[fold]!;
    const testEndMs = fold + 1 < input.options.windows ? starts[fold + 1]! : null;
    const evaluated = evaluateFold({
      fold,
      testStartMs,
      testEndMs,
      eligible: prepared.eligible,
      candidates,
      baselineValues: baseline.values,
      minWindowSamples: input.options.minWindowSamples,
    });
    if (evaluated === null || !foldHasEnoughSamples(evaluated, input.options.minWindowSamples)) {
      failures.push(`fold_${fold}:insufficient_window_samples`);
      if (evaluated !== null) folds.push(evaluated);
      continue;
    }
    folds.push(evaluated);
  }
  return { folds, failures };
}

interface OutOfSampleSummary {
  readonly selectedMetrics: AutoresearchMetrics | null;
  readonly baselineMetrics: AutoresearchMetrics | null;
  readonly netDelta: number | null;
  readonly pfDelta: ProfitFactorDeltaResult;
  readonly beatsBaseline: boolean;
}

function netDeltaOf(
  selected: AutoresearchMetrics | null,
  baseline: AutoresearchMetrics | null,
): number | null {
  if (selected === null || baseline === null) return null;
  return selected.netPnlUsd - baseline.netPnlUsd;
}

function beatsBaselineOutOfSample(
  selected: AutoresearchMetrics | null,
  baseline: AutoresearchMetrics | null,
  netDelta: number | null,
  hasFailures: boolean,
): boolean {
  if (hasFailures) return false;
  if (selected === null || baseline === null) return false;
  if (selected.count === 0 || baseline.count === 0) return false;
  if (netDelta === null || netDelta <= 0) return false;
  return comparableProfitFactor(selected) >= comparableProfitFactor(baseline);
}

function summarizeOutOfSample(
  folds: readonly FoldInternal[],
  hasFailures: boolean,
): OutOfSampleSummary {
  const selectedPnls = folds.flatMap((fold) => fold.selectedPnls);
  const baselinePnls = folds.flatMap((fold) => fold.baselinePnls);
  const selectedMetrics = selectedPnls.length > 0 ? metricsFromPnls(selectedPnls) : null;
  const baselineMetrics = baselinePnls.length > 0 ? metricsFromPnls(baselinePnls) : null;
  const netDelta = netDeltaOf(selectedMetrics, baselineMetrics);
  return {
    selectedMetrics,
    baselineMetrics,
    netDelta,
    pfDelta: profitFactorDelta(selectedMetrics, baselineMetrics),
    beatsBaseline: beatsBaselineOutOfSample(
      selectedMetrics,
      baselineMetrics,
      netDelta,
      hasFailures,
    ),
  };
}

function analyzeWalkForward(
  input: RunAutoresearchInput,
  baseline: AutoresearchBaseline,
  prepared: PreparedSamples,
  starts: readonly number[],
  baselineMetricsAll: AutoresearchMetrics | null,
): AutoresearchReport {
  const pool = buildCandidatePool(input);
  const run = runFolds(input, baseline, prepared, starts, pool.candidates);
  const summary = summarizeOutOfSample(run.folds, run.failures.length > 0);
  const selectedId = pickMostFrequentId(run.folds.map((fold) => fold.result));
  const resolution = recommendationFor(selectedId, pool.candidates, summary.beatsBaseline);
  const ok = run.failures.length === 0;
  return {
    ok,
    code: ok ? null : "insufficient_window_samples",
    generatedAt: new Date(input.options.nowMs).toISOString(),
    seed: input.options.seed,
    maxIterations: input.options.maxIterations,
    windows: input.options.windows,
    minWindowSamples: input.options.minWindowSamples,
    minTotalSamples: input.options.minTotalSamples,
    source: {
      readable: true,
      reason: null,
      totalSamples: prepared.total,
      eligibleSamples: prepared.eligible.length,
      excludedUnknownProvenance: prepared.excludedUnknownProvenance,
    },
    baseline: { values: baseline.values, metricsAll: baselineMetricsAll },
    candidates: {
      generated: pool.generated,
      evaluated: pool.candidates.length,
      rejected: pool.rejected,
    },
    folds: run.folds.map((fold) => fold.result),
    outOfSample: {
      selectedCandidateIds: run.folds
        .map((fold) => fold.result.selectedCandidateId)
        .filter((id): id is string => id !== null),
      selectedMetrics: summary.selectedMetrics,
      baselineMetrics: summary.baselineMetrics,
      netPnlUsdDelta: summary.netDelta,
      profitFactorDelta: summary.pfDelta.value,
      profitFactorDeltaUnbounded: summary.pfDelta.unbounded,
      beatsBaseline: summary.beatsBaseline,
    },
    recommendation: resolution.recommendation,
    recommendationReason: resolution.reason,
    failures: run.failures,
    autoApplied: false,
    profileWrites: [],
  };
}

interface RunAutoresearchInput {
  readonly baselineValues: ReadonlyMap<string, string>;
  readonly samples: readonly AutoresearchSample[];
  readonly options: AutoresearchOptions;
  readonly sourceReadable?: boolean | undefined;
  readonly sourceReason?: string | null | undefined;
  readonly extraCandidates?: readonly AutoresearchProposedCandidate[] | undefined;
}

export function runAutoresearch(input: RunAutoresearchInput): AutoresearchReport {
  const source: AutoresearchSource = {
    readable: input.sourceReadable ?? true,
    reason: input.sourceReason ?? null,
    missingTables: [],
    samples: input.samples,
  };
  const baseline = resolveAutoresearchBaseline(input.baselineValues);
  const prepared = prepareSamples(input.samples);
  const baselineMetricsAll = baseline.ok
    ? metricsForCandidate(baseline.values, prepared.eligible)
    : null;
  const failureInput: FailureReportInput = {
    options: input.options,
    sourceReadable: source.readable,
    sourceReason: source.reason,
    baseline,
    baselineMetricsAll,
    prepared,
  };
  const early = earlyFailure(input, source, baseline, prepared);
  if (early !== null) return buildReportFailure(failureInput, early.code, early.failures);
  const starts = foldStarts(uniqueTimestamps(prepared.eligible), input.options.windows);
  if (starts === null) {
    return buildReportFailure(failureInput, "insufficient_time_windows", [
      `windows:${input.options.windows}`,
    ]);
  }
  return analyzeWalkForward(input, baseline, prepared, starts, baselineMetricsAll);
}

// ─── Read-only SQLite loader ────────────────────────────────────────────────

interface SignalRow {
  readonly id: number;
  readonly timestamp: number;
  readonly outcome_recorded_at: number | null;
  readonly outcome_pnl_usd: number | null;
  readonly confidence: number;
  readonly fee_il_ratio: number;
  readonly volume_authenticity: number;
  readonly bin_utilization: number;
  readonly tvl_usd: number;
  readonly fee_il_known: number | null;
  readonly volume_auth_known: number | null;
  readonly bin_util_known: number | null;
}

interface NameRow {
  readonly name: string;
}

function emptySource(reason: string, missingTables: readonly string[] = []): AutoresearchSource {
  return { readable: false, reason, missingTables, samples: [] };
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? Number(value) : null;
}

function toSample(row: SignalRow): AutoresearchSample | null {
  const numbers = {
    timestamp: finiteOrNull(row.timestamp),
    outcomeRecordedAt: finiteOrNull(row.outcome_recorded_at),
    pnlUsd: finiteOrNull(row.outcome_pnl_usd),
    confidence: finiteOrNull(row.confidence),
    feeIlRatio: finiteOrNull(row.fee_il_ratio),
    volumeAuthenticity: finiteOrNull(row.volume_authenticity),
    binUtilization: finiteOrNull(row.bin_utilization),
    tvlUsd: finiteOrNull(row.tvl_usd),
  };
  if (Object.values(numbers).some((value) => value === null)) return null;
  return {
    id: Number(row.id),
    timestamp: numbers.timestamp!,
    outcomeRecordedAt: numbers.outcomeRecordedAt!,
    pnlUsd: numbers.pnlUsd!,
    feeIlRatio: numbers.feeIlRatio!,
    volumeAuthenticity: numbers.volumeAuthenticity!,
    binUtilization: numbers.binUtilization!,
    confidence: numbers.confidence!,
    tvlUsd: numbers.tvlUsd!,
    feeIlKnown: Number(row.fee_il_known ?? 0) === 1,
    volumeAuthKnown: Number(row.volume_auth_known ?? 0) === 1,
    binUtilKnown: Number(row.bin_util_known ?? 0) === 1,
  };
}

export function loadAutoresearchSamples(dbPath: string): AutoresearchSource {
  if (!existsSync(dbPath)) return emptySource("database not found");
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch (error) {
    return emptySource(error instanceof Error ? error.message : "database open failed");
  }
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    // SAFETY: sqlite_master returns a TEXT name column.
    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as readonly NameRow[];
    if (!tables.some((row) => row.name === "signal_snapshots")) {
      return emptySource("missing tables: signal_snapshots", ["signal_snapshots"]);
    }
    // SAFETY: the SELECT projects exactly the SignalRow columns.
    const rows = db
      .query(
        `SELECT id, timestamp, outcome_recorded_at, outcome_pnl_usd, confidence,
                fee_il_ratio, volume_authenticity, bin_utilization, tvl_usd,
                fee_il_known, volume_auth_known, bin_util_known
         FROM signal_snapshots
         WHERE action = 'ENTER'
           AND outcome_pnl_usd IS NOT NULL
           AND outcome_recorded_at IS NOT NULL
         ORDER BY timestamp ASC, id ASC`,
      )
      .all() as readonly SignalRow[];
    const samples: AutoresearchSample[] = [];
    for (const row of rows) {
      const sample = toSample(row);
      if (sample !== null) samples.push(sample);
    }
    return { readable: true, reason: null, missingTables: [], samples };
  } catch (error) {
    return emptySource(error instanceof Error ? error.message : "database read failed");
  } finally {
    db.close();
  }
}
