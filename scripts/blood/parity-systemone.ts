// Parity family: System One promotion gate kernels plus the pure advisory
// fixed-point math (labels, cohort lifts, stress halve, budgets, chunking,
// cache buckets).
//
// The promotion-gate kernels are Blood primary and their TypeScript twins
// were retired (Phase 4 batch 15); the committed fixture's expected values are
// the frozen oracle. The advisory kernels mirror live TS oracles in
// `engine/systemone-calibration.ts`, `engine/systemone-report.ts`,
// `engine/cycle/systemone-runtime.ts`, `engine/systemone-models.ts` and
// `engine/systemone-gate.ts`. Fixtures come from
// `scripts/blood/gen-systemone-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";

const u = z.number().int().min(0);
const i = z.number().int();

const floorCase = z.object({
  name: z.string(),
  min_samples: u,
  expected_floor: u,
});

const promotionCase = z.object({
  name: z.string(),
  total: u,
  high: u,
  low: u,
  min_samples: u,
  avg_lift: z.boolean(),
  high_avg_pos: z.boolean(),
  win_rate_nonneg: z.boolean(),
  pf_lift: z.boolean(),
  calibration: z.boolean(),
  brier_beats: z.boolean(),
  single_provider: z.boolean(),
  expected_ready: z.boolean(),
});

const drainCase = z.object({
  name: z.string(),
  entry_tvl_micro: u,
  peak_tvl_micro: u,
  last_tvl_micro: u,
  sample_count: u,
  expected_code: u,
});
const washCase = z.object({
  name: z.string(),
  peak_turnover_ppm: u,
  last_turnover_ppm: u,
  sample_count: u,
  expected_code: u,
});
const spikeCase = z.object({
  name: z.string(),
  peak_apr_bps: u,
  last_apr_bps: u,
  sample_count: u,
  expected_code: u,
});
const cohortCase = z.object({
  name: z.string(),
  high_pnls: z.array(i),
  low_pnls: z.array(i),
  expected_high_count: u,
  expected_low_count: u,
  expected_both_present: z.boolean(),
  expected_positive_high_net_pnl: z.boolean(),
  expected_positive_high_avg_pnl: z.boolean(),
  expected_avg_pnl_lift: z.boolean(),
  expected_win_rate_nonnegative: z.boolean(),
  expected_profit_factor_lift: z.boolean(),
  expected_expectancy_lift: z.boolean(),
});
const stressHalveCase = z.object({
  name: z.string(),
  paper_trading: z.boolean(),
  halve_enabled: z.boolean(),
  judgements_ok: z.boolean(),
  stress_micro: u,
  threshold_micro: u,
  full_size_micro: u,
  min_size_micro: u,
  expected_halved: z.boolean(),
  expected_floored: z.boolean(),
  expected_size_micro: u,
});
const dailyBudgetCase = z.object({
  name: z.string(),
  budget_micro: u,
  spend_micro: u,
  expected_ok: z.boolean(),
});
const chunkCase = z.object({
  name: z.string(),
  count: u,
  max_per_call: u,
  expected_chunks: u,
});
const volatilityBucketCase = z.object({
  name: z.string(),
  has_value: z.boolean(),
  volatility_milli: i,
  expected_bucket: u,
});
const driftBucketCase = z.object({
  name: z.string(),
  has_value: z.boolean(),
  net_drift_bins: i,
  expected_bucket: u,
});

const systemOneFixture = z.object({
  floor: z.array(floorCase).min(1),
  promotion: z.array(promotionCase).min(1),
  drain: z.array(drainCase).min(1),
  wash: z.array(washCase).min(1),
  spike: z.array(spikeCase).min(1),
  cohort: z.array(cohortCase).min(1),
  stress_halve: z.array(stressHalveCase).min(1),
  daily_budget: z.array(dailyBudgetCase).min(1),
  chunk: z.array(chunkCase).min(1),
  volatility_bucket: z.array(volatilityBucketCase).min(1),
  drift_bucket: z.array(driftBucketCase).min(1),
});

const simpleRow = z.object({
  family: z.string(),
  name: z.string(),
  verdict: z.union([z.boolean(), u]),
});
const cohortRow = z
  .object({
    family: z.literal("systemone_cohort"),
    name: z.string(),
    high_count: u,
    low_count: u,
    both_present: z.boolean(),
    positive_high_net_pnl: z.boolean(),
    positive_high_avg_pnl: z.boolean(),
    avg_pnl_lift: z.boolean(),
    win_rate_nonnegative: z.boolean(),
    profit_factor_lift: z.boolean(),
    expectancy_lift: z.boolean(),
  })
  .strict();
const stressHalveRow = z
  .object({
    family: z.literal("systemone_stress_halve"),
    name: z.string(),
    halved: z.boolean(),
    floored: z.boolean(),
    size_micro: u,
  })
  .strict();
const systemOneRow = z.union([cohortRow, stressHalveRow, simpleRow]);

type SystemOneFixture = z.infer<typeof systemOneFixture>;
type SystemOneRow = z.infer<typeof systemOneRow>;

interface ExpectedSimpleRow {
  readonly family: string;
  readonly name: string;
  readonly verdict: boolean | number;
}

function expectedRows(f: SystemOneFixture): ExpectedSimpleRow[] {
  return [
    ...f.floor.map((c) => ({
      family: "systemone_floor",
      name: c.name,
      verdict: c.expected_floor,
    })),
    ...f.promotion.map((c) => ({
      family: "systemone_promotion",
      name: c.name,
      verdict: c.expected_ready,
    })),
    ...f.drain.map((c) => ({
      family: "systemone_drain",
      name: c.name,
      verdict: c.expected_code,
    })),
    ...f.wash.map((c) => ({
      family: "systemone_wash",
      name: c.name,
      verdict: c.expected_code,
    })),
    ...f.spike.map((c) => ({
      family: "systemone_spike",
      name: c.name,
      verdict: c.expected_code,
    })),
  ];
}

// oxlint-disable-next-line complexity -- per-kernel row-by-row fixture comparison.
function compareRows(f: SystemOneFixture, rows: ReadonlyArray<SystemOneRow>): Diff[] {
  const expectedCount =
    f.floor.length +
    f.promotion.length +
    f.drain.length +
    f.wash.length +
    f.spike.length +
    f.cohort.length +
    f.stress_halve.length +
    f.daily_budget.length +
    f.chunk.length +
    f.volatility_bucket.length +
    f.drift_bucket.length;
  if (rows.length !== expectedCount) {
    return [`row count blood=${rows.length} fixture=${expectedCount}`];
  }
  const diffs: Diff[] = [];
  const simple = expectedRows(f);
  let index = 0;
  for (const want of simple) {
    const got = rows[index++];
    if (got === undefined || got.family !== want.family || got.name !== want.name) {
      diffs.push(`${want.name}: row ${index - 1} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (!("verdict" in got) || got.verdict !== want.verdict) {
      diffs.push(
        `${want.name}.verdict: blood ${"verdict" in got ? String(got.verdict) : "?"} ts ${String(want.verdict)}`,
      );
    }
  }
  for (const c of f.cohort) {
    const got = rows[index++];
    if (got?.family !== "systemone_cohort" || !("high_count" in got) || got.name !== c.name) {
      diffs.push(`${c.name}: row ${index - 1} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (
      got.high_count !== c.expected_high_count ||
      got.low_count !== c.expected_low_count ||
      got.both_present !== c.expected_both_present ||
      got.positive_high_net_pnl !== c.expected_positive_high_net_pnl ||
      got.positive_high_avg_pnl !== c.expected_positive_high_avg_pnl ||
      got.avg_pnl_lift !== c.expected_avg_pnl_lift ||
      got.win_rate_nonnegative !== c.expected_win_rate_nonnegative ||
      got.profit_factor_lift !== c.expected_profit_factor_lift ||
      got.expectancy_lift !== c.expected_expectancy_lift
    ) {
      diffs.push(`${c.name}: cohort blood mismatch`);
    }
  }
  for (const c of f.stress_halve) {
    const got = rows[index++];
    if (got?.family !== "systemone_stress_halve" || !("halved" in got) || got.name !== c.name) {
      diffs.push(`${c.name}: row ${index - 1} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (
      got.halved !== c.expected_halved ||
      got.floored !== c.expected_floored ||
      got.size_micro !== c.expected_size_micro
    ) {
      diffs.push(`${c.name}: stress_halve blood mismatch`);
    }
  }
  for (const c of f.daily_budget) {
    const got = rows[index++];
    if (got?.family !== "systemone_daily_budget" || got.name !== c.name) {
      diffs.push(`${c.name}: row ${index - 1} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (!("verdict" in got) || got.verdict !== c.expected_ok) {
      diffs.push(`${c.name}.verdict: blood mismatch`);
    }
  }
  for (const c of f.chunk) {
    const got = rows[index++];
    if (got?.family !== "systemone_chunk" || got.name !== c.name) {
      diffs.push(`${c.name}: row ${index - 1} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (!("verdict" in got) || got.verdict !== c.expected_chunks) {
      diffs.push(`${c.name}.verdict: blood mismatch`);
    }
  }
  for (const c of f.volatility_bucket) {
    const got = rows[index++];
    if (got?.family !== "systemone_volatility_bucket" || got.name !== c.name) {
      diffs.push(`${c.name}: row ${index - 1} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (!("verdict" in got) || got.verdict !== c.expected_bucket) {
      diffs.push(`${c.name}.verdict: blood mismatch`);
    }
  }
  for (const c of f.drift_bucket) {
    const got = rows[index++];
    if (got?.family !== "systemone_drift_bucket" || got.name !== c.name) {
      diffs.push(`${c.name}: row ${index - 1} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (!("verdict" in got) || got.verdict !== c.expected_bucket) {
      diffs.push(`${c.name}.verdict: blood mismatch`);
    }
  }
  return diffs;
}

const systemOne = {
  id: "systemone",
  fixture: "fixtures/systemone-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = systemOneFixture.safeParse(JSON.parse(text));
    return parsed.success ? [] : [`systemone fixture malformed: ${parsed.error.message}`];
  },
  compare(text: string, output: string): Diff[] {
    const parsed = systemOneFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`systemone fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(systemOneRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`systemone blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { systemOne };
