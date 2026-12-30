// Generates the Blood parity fixture table for the System One promotion gate
// kernels (`native/blood/systemone_kernels.blood`).
//
// Frozen oracle: both promotion-gate kernels are Blood primary and their
// TypeScript twins were retired (Phase 4 batch 15); the fixture is the frozen
// contract and the committed `systemone-cases.json` is the oracle.
//
// Regenerate with: bun run scripts/blood/gen-systemone-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  deriveObservedEventLabels,
  type SystemOneSnapshotPoint,
} from "../../engine/systemone-calibration.js";
import {
  evaluateSystemOneExpectancyLift,
  systemOneWithinDailyBudget,
} from "../../engine/systemone-report.js";
import { resolveSystemOneStressHalve } from "../../engine/cycle/systemone-runtime.js";
import { chunkSystemOneQuestions } from "../../engine/systemone-models.js";
import {
  systemOneDriftBucketCode,
  systemOneVolatilityBucketCode,
} from "../../engine/systemone-gate.js";

/** Frozen fixture-authoring copy of the retired System One cohort floor. */
function frozenSystemOneCohortFloor(minSamples: number): number {
  return Math.max(10, Math.ceil(minSamples / 2));
}

/** Frozen fixture-authoring copy of the retired System One promotion conjunction. */
function frozenSystemOnePromotionReady(input: {
  readonly total: number;
  readonly high: number;
  readonly low: number;
  readonly minSamples: number;
  readonly avgPnlLift: boolean;
  readonly positiveHighAvgPnl: boolean;
  readonly winRateNonNegative: boolean;
  readonly profitFactorLift: boolean;
  readonly calibrationAvailable: boolean;
  readonly brierBeatsBaseRate: boolean;
  readonly singleProviderModel: boolean;
}): boolean {
  const floor = frozenSystemOneCohortFloor(input.minSamples);
  return (
    input.total >= input.minSamples &&
    input.high >= floor &&
    input.low >= floor &&
    input.avgPnlLift &&
    input.positiveHighAvgPnl &&
    input.winRateNonNegative &&
    input.profitFactorLift &&
    input.calibrationAvailable &&
    input.brierBeatsBaseRate &&
    input.singleProviderModel
  );
}

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/systemone-cases.json",
);

const floor = [0, 1, 2, 3, 4, 19, 20, 21, 30, 31, 100].map((minSamples) => ({
  name: `min_samples_${minSamples}`,
  min_samples: minSamples,
  expected_floor: frozenSystemOneCohortFloor(minSamples),
}));

const allTrue = {
  avgPnlLift: true,
  positiveHighAvgPnl: true,
  winRateNonNegative: true,
  profitFactorLift: true,
  calibrationAvailable: true,
  brierBeatsBaseRate: true,
  singleProviderModel: true,
};

const promotionInputs = [
  { total: 20, high: 10, low: 10, minSamples: 20, checks: allTrue },
  { total: 30, high: 1, low: 29, minSamples: 30, checks: allTrue },
  { total: 30, high: 15, low: 15, minSamples: 30, checks: allTrue },
  { total: 19, high: 10, low: 9, minSamples: 20, checks: allTrue },
  { total: 20, high: 10, low: 9, minSamples: 20, checks: allTrue },
  { total: 20, high: 10, low: 10, minSamples: 20, checks: { ...allTrue, avgPnlLift: false } },
  {
    total: 20,
    high: 10,
    low: 10,
    minSamples: 20,
    checks: { ...allTrue, positiveHighAvgPnl: false },
  },
  {
    total: 20,
    high: 10,
    low: 10,
    minSamples: 20,
    checks: { ...allTrue, winRateNonNegative: false },
  },
  { total: 20, high: 10, low: 10, minSamples: 20, checks: { ...allTrue, profitFactorLift: false } },
  {
    total: 20,
    high: 10,
    low: 10,
    minSamples: 20,
    checks: { ...allTrue, calibrationAvailable: false },
  },
  {
    total: 20,
    high: 10,
    low: 10,
    minSamples: 20,
    checks: { ...allTrue, brierBeatsBaseRate: false },
  },
  {
    total: 20,
    high: 10,
    low: 10,
    minSamples: 20,
    checks: { ...allTrue, singleProviderModel: false },
  },
] as const;

const promotion = promotionInputs.map((v, index) => ({
  name: `case_${index}_total_${v.total}_high_${v.high}_low_${v.low}_min_${v.minSamples}`,
  total: v.total,
  high: v.high,
  low: v.low,
  min_samples: v.minSamples,
  avg_lift: v.checks.avgPnlLift,
  high_avg_pos: v.checks.positiveHighAvgPnl,
  win_rate_nonneg: v.checks.winRateNonNegative,
  pf_lift: v.checks.profitFactorLift,
  calibration: v.checks.calibrationAvailable,
  brier_beats: v.checks.brierBeatsBaseRate,
  single_provider: v.checks.singleProviderModel,
  expected_ready: frozenSystemOnePromotionReady({
    total: v.total,
    high: v.high,
    low: v.low,
    minSamples: v.minSamples,
    ...v.checks,
  }),
}));

// ─── System One pure advisory math (fixed-point projections) ─────────────────

const MICRO = 1_000_000;

function labelCode(label: boolean | null): number {
  return label === null ? 0 : label ? 2 : 1;
}

function snapshotsOf(
  points: ReadonlyArray<{
    readonly tvl: number;
    readonly volume?: number | null;
    readonly fees?: number | null;
    readonly source?: string;
  }>,
): SystemOneSnapshotPoint[] {
  return points.map((p, index) => ({
    timestamp: index + 1,
    tvlUsd: p.tvl,
    volume24hUsd: p.volume ?? null,
    fees24hUsd: p.fees ?? null,
    statsSource: p.source ?? "datapi",
  }));
}

function deriveLabels(points: ReadonlyArray<Parameters<typeof snapshotsOf>[0][number]>) {
  return deriveObservedEventLabels({
    openedAt: 0,
    closedAt: 1000,
    snapshots: snapshotsOf(points),
  });
}

const drainInputs: ReadonlyArray<ReadonlyArray<number>> = [
  [],
  [1_000_000],
  [6_000_000, 8_000_000],
  [10_000_000, 20_000_000, 8_000_000],
  [10_000_000, 20_000_000, 9_999_999],
  [10_000_000, 20_000_000, 10_000_000],
  [800_000, 1_000_000, 800_000],
  [10_000_000, 20_000_000, 16_000_000],
  [10_000_000, 20_000_000, 15_999_999],
];
const drain = drainInputs
  .filter((tvls) => tvls.length > 0)
  .map((tvls, index) => {
    const labels = deriveLabels(tvls.map((tvl) => ({ tvl: tvl / MICRO })));
    const peak = Math.max(...tvls);
    const entry = tvls[0]!;
    const last = tvls[tvls.length - 1]!;
    return {
      name: `drain_${index}_n${tvls.length}`,
      entry_tvl_micro: entry,
      peak_tvl_micro: peak,
      last_tvl_micro: last,
      sample_count: tvls.length,
      expected_code: labelCode(labels.drainRisk),
    };
  });
{
  const labels = deriveLabels([]);
  drain.push({
    name: "drain_empty",
    entry_tvl_micro: 0,
    peak_tvl_micro: 0,
    last_tvl_micro: 0,
    sample_count: 0,
    expected_code: labelCode(labels.drainRisk),
  });
}

const washSeries: ReadonlyArray<ReadonlyArray<number>> = [
  [5, 1.25],
  [5, 1.3],
  [1.9, 1.9],
  [2, 2],
  [2, 0.5],
  [5, 1.25, 1.3],
  [4, 4],
];
const wash = [
  {
    name: "wash_empty",
    peak_turnover_ppm: 0,
    last_turnover_ppm: 0,
    sample_count: 0,
    expected_code: labelCode(deriveLabels([]).washManipulation),
  },
  ...washSeries.map((turnovers, index) => {
    const labels = deriveLabels(turnovers.map((v) => ({ tvl: 1, volume: v })));
    const ppm = turnovers.map((v) => Math.round(v * 1_000_000));
    return {
      name: `wash_${index}_n${turnovers.length}`,
      peak_turnover_ppm: Math.max(...ppm),
      last_turnover_ppm: ppm[ppm.length - 1]!,
      sample_count: turnovers.length,
      expected_code: labelCode(labels.washManipulation),
    };
  }),
];
{
  const labels = deriveLabels([
    { tvl: 1, volume: 5 },
    { tvl: 1, volume: 1.25, source: "heuristic" },
  ]);
  wash.push({
    name: "wash_unmeasured_skipped",
    peak_turnover_ppm: 5_000_000,
    last_turnover_ppm: 5_000_000,
    sample_count: 1,
    expected_code: labelCode(labels.washManipulation),
  });
}

const spikeSeries: ReadonlyArray<ReadonlyArray<number>> = [
  [5, 1.25],
  [5, 1.3],
  [0.9, 0.9],
  [1, 1],
  [1, 0.25],
  [5, 1.25, 1.25],
  [3, 3],
];
const spike = [
  {
    name: "spike_empty",
    peak_apr_bps: 0,
    last_apr_bps: 0,
    sample_count: 0,
    expected_code: labelCode(deriveLabels([]).spikeExhaustion),
  },
  ...spikeSeries.map((fees, index) => {
    // tvl 365 -> APR% = fees * 100; fee bps = fees * 10_000.
    const labels = deriveLabels(fees.map((fee) => ({ tvl: 365, fees: fee })));
    const bps = fees.map((fee) => Math.round(fee * 100 * 100));
    return {
      name: `spike_${index}_n${fees.length}`,
      peak_apr_bps: Math.max(...bps),
      last_apr_bps: bps[bps.length - 1]!,
      sample_count: fees.length,
      expected_code: labelCode(labels.spikeExhaustion),
    };
  }),
];
{
  const labels = deriveLabels([
    { tvl: 365, fees: 5 },
    { tvl: 365, fees: 1, source: "geckoterminal" },
  ]);
  spike.push({
    name: "spike_modeled_fees_skipped",
    peak_apr_bps: 50_000,
    last_apr_bps: 50_000,
    sample_count: 1,
    expected_code: labelCode(labels.spikeExhaustion),
  });
}

const largeCohortHigh = Array.from({ length: 50_000 }, () => 4000);
const largeCohortLow = Array.from({ length: 50_000 }, () => 0);

const cohortInputs: ReadonlyArray<{
  readonly name: string;
  readonly high: ReadonlyArray<number>;
  readonly low: ReadonlyArray<number>;
}> = [
  { name: "empty", high: [], low: [] },
  { name: "high-only", high: [1.5, 2.5], low: [] },
  { name: "clear-lift", high: [1.5, 2.5], low: [-0.5, -1.5] },
  { name: "indifferent", high: [1, -1], low: [1, -1] },
  { name: "negative-high", high: [-0.5, -1.5], low: [-2.5, -3.5] },
  { name: "high-lossless", high: [1, 2], low: [0.5, -0.5] },
  { name: "both-lossless", high: [1, 2], low: [0.5, 1.5] },
  { name: "high-zero-loss-zero-win", high: [0, 0], low: [0, 0] },
  { name: "winrate-tie", high: [1, -1], low: [2, -2] },
  { name: "winrate-negative", high: [1, -1, -1], low: [-1, -1, 3] },
  { name: "low-profit-factor-worse", high: [1, -1], low: [2, -0.5] },
  { name: "profit-factor-wide-product", high: [4000, -1000], low: [2000, -3000] },
  { name: "large-cohort-avg-lift-overflow", high: largeCohortHigh, low: largeCohortLow },
];
const cohort = cohortInputs.map((c) => {
  const flags = evaluateSystemOneExpectancyLift(c.high, c.low);
  return {
    name: c.name,
    high_pnls: c.high.map((v) => Math.round(v * MICRO)),
    low_pnls: c.low.map((v) => Math.round(v * MICRO)),
    expected_high_count: flags.high.count,
    expected_low_count: flags.low.count,
    expected_both_present: flags.bothCohortsPresent,
    expected_positive_high_net_pnl: flags.positiveHighNetPnl,
    expected_positive_high_avg_pnl: flags.positiveHighAvgPnl,
    expected_avg_pnl_lift: flags.avgPnlLift,
    expected_win_rate_nonnegative: flags.winRateNonNegative,
    expected_profit_factor_lift: flags.profitFactorLift,
    expected_expectancy_lift: flags.expectancyLift,
  };
});

const stressInputs: ReadonlyArray<{
  readonly name: string;
  readonly paper: boolean | undefined;
  readonly enabled: boolean | undefined;
  readonly ok: boolean;
  readonly stress: number | null;
  readonly threshold: number;
  readonly fullSizeUsd: number;
  readonly minSizeUsd?: number;
}> = [
  {
    name: "halve-basic",
    paper: true,
    enabled: true,
    ok: true,
    stress: 0.5,
    threshold: 0.35,
    fullSizeUsd: 100,
  },
  {
    name: "not-paper",
    paper: false,
    enabled: true,
    ok: true,
    stress: 0.5,
    threshold: 0.35,
    fullSizeUsd: 100,
  },
  {
    name: "not-enabled",
    paper: true,
    enabled: false,
    ok: true,
    stress: 0.5,
    threshold: 0.35,
    fullSizeUsd: 100,
  },
  {
    name: "not-ok",
    paper: true,
    enabled: true,
    ok: false,
    stress: 0.5,
    threshold: 0.35,
    fullSizeUsd: 100,
  },
  {
    name: "below-threshold",
    paper: true,
    enabled: true,
    ok: true,
    stress: 0.34,
    threshold: 0.35,
    fullSizeUsd: 100,
  },
  {
    name: "at-threshold",
    paper: true,
    enabled: true,
    ok: true,
    stress: 0.35,
    threshold: 0.35,
    fullSizeUsd: 100,
  },
  {
    name: "floor-clamps",
    paper: true,
    enabled: true,
    ok: true,
    stress: 0.9,
    threshold: 0.35,
    fullSizeUsd: 15,
    minSizeUsd: 10,
  },
  {
    name: "floor-not-above-half",
    paper: true,
    enabled: true,
    ok: true,
    stress: 0.9,
    threshold: 0.35,
    fullSizeUsd: 100,
    minSizeUsd: 10,
  },
  {
    name: "floor-never-exceeds-full",
    paper: true,
    enabled: true,
    ok: true,
    stress: 0.9,
    threshold: 0.35,
    fullSizeUsd: 8,
    minSizeUsd: 10,
  },
];
const stressHalve = stressInputs.map((c) => {
  const judgments = c.ok
    ? { ok: true as const, regimeStressNoul: c.stress }
    : { ok: false as const, regimeStressNoul: c.stress };
  const result = resolveSystemOneStressHalve({
    paperTrading: c.paper,
    halveEnabled: c.enabled,
    threshold: c.threshold,
    judgments,
    fullSizeUsd: c.fullSizeUsd,
    minSizeUsd: c.minSizeUsd,
  });
  return {
    name: c.name,
    paper_trading: c.paper === true,
    halve_enabled: c.enabled === true,
    judgements_ok: c.ok,
    stress_micro: Math.round((c.stress ?? 0) * MICRO),
    threshold_micro: Math.round(c.threshold * MICRO),
    full_size_micro: Math.round(c.fullSizeUsd * MICRO),
    min_size_micro: Math.round((c.minSizeUsd ?? 10) * MICRO),
    expected_halved: result.halved,
    expected_floored: result.floored,
    expected_size_micro: Math.round(result.positionSizeUsd * MICRO),
  };
});

const dailyBudgetCases: ReadonlyArray<readonly [string, number, number]> = [
  ["off", 0, 12],
  ["under", 5, 4.5],
  ["equal", 5, 5],
  ["over", 5, 5.000001],
];
const dailyBudget = dailyBudgetCases.map(([name, budget, spend]) => ({
  name,
  budget_micro: Math.round(budget * MICRO),
  spend_micro: Math.round(spend * MICRO),
  expected_ok: systemOneWithinDailyBudget(budget, spend),
}));

const chunkCases = [
  { count: 0, max: 3 },
  { count: 1, max: 3 },
  { count: 3, max: 3 },
  { count: 4, max: 3 },
  { count: 10, max: 1 },
  { count: 10, max: 0 },
  { count: 7, max: 7 },
];
const chunk = chunkCases.map((c) => ({
  name: `count${c.count}_max${c.max}`,
  count: c.count,
  max_per_call: c.max,
  expected_chunks: chunkSystemOneQuestions(
    Array.from({ length: c.count }, (_, index) => index),
    c.max,
  ).length,
}));

const volatilityCases: ReadonlyArray<number | undefined> = [
  undefined,
  Number.NaN,
  -1,
  0,
  1.999,
  2,
  5.999,
  6,
  14.999,
  15,
  100,
];
const volatilityBucket = volatilityCases.map((value, index) => {
  const milli = value !== undefined && Number.isFinite(value) ? Math.round(value * 1000) : 0;
  return {
    name: `vol_${index}`,
    has_value: value !== undefined && Number.isFinite(value),
    volatility_milli: milli,
    expected_bucket: systemOneVolatilityBucketCode(value),
  };
});

const driftCases: ReadonlyArray<number | undefined> = [
  undefined,
  Number.NaN,
  -30,
  -20,
  -8,
  -3,
  0,
  3,
  8,
  20,
  30,
];
const driftBucket = driftCases.map((value, index) => ({
  name: `drift_${index}`,
  has_value: value !== undefined && Number.isFinite(value),
  net_drift_bins: value !== undefined && Number.isFinite(value) ? Math.round(value) : 0,
  expected_bucket: systemOneDriftBucketCode(value),
}));

writeFileSync(
  FIXTURE_PATH,
  `${JSON.stringify(
    {
      floor,
      promotion,
      drain,
      wash,
      spike,
      cohort,
      stress_halve: stressHalve,
      daily_budget: dailyBudget,
      chunk,
      volatility_bucket: volatilityBucket,
      drift_bucket: driftBucket,
    },
    null,
    2,
  )}\n`,
);
console.log(
  `systemone fixtures: ${floor.length} floor, ${promotion.length} promotion, ${drain.length} drain, ${wash.length} wash, ${spike.length} spike, ${cohort.length} cohort, ${stressHalve.length} stress-halve, ${dailyBudget.length} daily-budget, ${chunk.length} chunk, ${volatilityBucket.length} volatility-bucket, ${driftBucket.length} drift-bucket rows`,
);
