// Generates the Blood parity fixture table for the `risk-budget-kelly` integer
// kernel (`native/blood/risk_budget_kelly_kernels.blood`).
//
// Oracle: `engine/lp-sizing-integer.ts` (`computeRiskBudgetKellyInteger`), the
// 1:1 twin of `risk_budget_kelly` in `native/lean/PrismFormal/Kernels.lean`.
// Every expected value is recomputed on each parity run (a stale fixture fails
// the gate).
//
// Regenerate with: bun run scripts/blood/gen-risk-budget-kelly-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectedOfRow, type RiskBudgetKellyFixtureRow } from "./oracle-risk-budget-kelly.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/risk-budget-kelly-cases.json",
);

interface CaseInput {
  readonly name: string;
  readonly equity_micro?: number;
  readonly static_ceiling_micro?: number;
  readonly risk_budget_bps?: number;
  readonly stop_loss_bps?: number;
  readonly round_trip_cost_bps?: number;
  readonly fixed_overhead_micro?: number;
  readonly win_rate_bps?: number;
  readonly avg_win_bps?: number;
  readonly avg_loss_bps?: number;
  readonly kelly_fraction_bps?: number;
  readonly sample_count?: number;
  readonly min_samples?: number;
  readonly min_scale_bps?: number;
  readonly max_scale_bps?: number;
}

const BASE: Required<Omit<CaseInput, "name">> = {
  equity_micro: 1_000_000_000, // $1,000
  static_ceiling_micro: 500_000_000, // $500
  risk_budget_bps: 200, // 2% of equity at the stop
  stop_loss_bps: 600, // 6% two-sided stop
  round_trip_cost_bps: 200, // 2% modeled round-trip drag
  fixed_overhead_micro: 10_000, // $0.01 fixed tx overhead
  win_rate_bps: 0,
  avg_win_bps: 0,
  avg_loss_bps: 0,
  kelly_fraction_bps: 2_500,
  sample_count: 0,
  min_samples: 20,
  min_scale_bps: 2_500,
  max_scale_bps: 10_000,
};

const KELLY_SUFFICIENT = {
  win_rate_bps: 6_000,
  avg_win_bps: 1_000,
  avg_loss_bps: 600,
  sample_count: 50,
} as const;

function row(spec: CaseInput): RiskBudgetKellyFixtureRow {
  const { name, ...overrides } = spec;
  const candidate: RiskBudgetKellyFixtureRow = {
    name,
    ...BASE,
    ...overrides,
    expected_risk_budget_size_micro_usd: 0,
    expected_kelly_multiplier_bps: 0,
    expected_final_size_micro_usd: 0,
  };
  const expected = expectedOfRow(candidate);
  return {
    ...candidate,
    expected_risk_budget_size_micro_usd: expected.riskBudgetSizeMicroUsd,
    expected_kelly_multiplier_bps: expected.kellyMultiplierBps,
    expected_final_size_micro_usd: expected.finalSizeMicroUsd,
  };
}

function namedRows(): RiskBudgetKellyFixtureRow[] {
  return [
    row({ name: "base-two-sided" }),
    row({ name: "wide-single-sided-stop", stop_loss_bps: 1_200 }),
    row({
      name: "risk-cap-above-equity",
      risk_budget_bps: 5_000,
      stop_loss_bps: 100,
      round_trip_cost_bps: 0,
    }),
    row({ name: "overhead-consumes-risk", fixed_overhead_micro: 20_000_000 }),
    row({ name: "overhead-exceeds-risk", fixed_overhead_micro: 25_000_000 }),
    row({ name: "risk-disabled-kelly-off", risk_budget_bps: 0 }),
    row({ name: "stop-unknown-disables-risk", stop_loss_bps: 0 }),
    row({ name: "risk-zero-equity", equity_micro: 0, risk_budget_bps: 5_000 }),
    row({ name: "static-ceiling-zero", static_ceiling_micro: 0 }),
    row({ name: "static-below-risk", static_ceiling_micro: 100_000_000 }),
    row({
      name: "kelly-positive-clamped",
      ...KELLY_SUFFICIENT,
    }),
    row({
      name: "kelly-moderate-positive",
      win_rate_bps: 4_000,
      avg_win_bps: 1_000,
      avg_loss_bps: 500,
      sample_count: 50,
    }),
    row({
      name: "kelly-negative-throttles",
      win_rate_bps: 4_000,
      avg_win_bps: 500,
      avg_loss_bps: 1_000,
      sample_count: 50,
    }),
    row({
      name: "kelly-zero-edge-throttles",
      win_rate_bps: 5_000,
      avg_win_bps: 1_000,
      avg_loss_bps: 1_000,
      sample_count: 50,
    }),
    row({
      name: "kelly-insufficient-sample-noop",
      win_rate_bps: 4_000,
      avg_win_bps: 500,
      avg_loss_bps: 1_000,
      sample_count: 19,
    }),
    row({
      name: "kelly-zero-samples-noop",
      win_rate_bps: 6_000,
      avg_win_bps: 1_000,
      avg_loss_bps: 600,
      sample_count: 0,
    }),
    row({
      name: "kelly-zero-min-samples-noop",
      win_rate_bps: 6_000,
      avg_win_bps: 1_000,
      avg_loss_bps: 600,
      sample_count: 50,
      min_samples: 0,
    }),
    row({
      name: "kelly-no-wins-throttles",
      win_rate_bps: 0,
      avg_win_bps: 0,
      avg_loss_bps: 600,
      sample_count: 50,
    }),
    row({
      name: "kelly-no-losses-caps",
      win_rate_bps: 6_000,
      avg_win_bps: 1_000,
      avg_loss_bps: 0,
      sample_count: 50,
    }),
    row({
      name: "kelly-zero-legs-low-win-throttles",
      win_rate_bps: 4_000,
      avg_win_bps: 0,
      avg_loss_bps: 0,
      sample_count: 50,
    }),
    row({
      name: "kelly-zero-legs-high-win-caps",
      win_rate_bps: 6_000,
      avg_win_bps: 0,
      avg_loss_bps: 0,
      sample_count: 50,
    }),
    row({
      name: "kelly-fraction-low-clamped",
      ...KELLY_SUFFICIENT,
      kelly_fraction_bps: 0,
    }),
    row({
      name: "kelly-fraction-high-clamped",
      ...KELLY_SUFFICIENT,
      kelly_fraction_bps: 10_000,
    }),
    row({
      name: "kelly-custom-scales",
      win_rate_bps: 4_000,
      avg_win_bps: 1_000,
      avg_loss_bps: 500,
      sample_count: 50,
      min_scale_bps: 1_000,
      max_scale_bps: 5_000,
    }),
    row({
      name: "kelly-min-above-max",
      ...KELLY_SUFFICIENT,
      min_scale_bps: 6_000,
      max_scale_bps: 3_000,
    }),
    row({
      name: "kelly-min-above-ceiling",
      ...KELLY_SUFFICIENT,
      min_scale_bps: 20_000,
      max_scale_bps: 20_000,
    }),
    row({
      name: "kelly-win-rate-over-ceiling",
      win_rate_bps: 15_000,
      avg_win_bps: 1_000,
      avg_loss_bps: 600,
      sample_count: 50,
    }),
    row({
      name: "kelly-tiny-stop-caps-at-equity",
      risk_budget_bps: 200,
      stop_loss_bps: 1,
      round_trip_cost_bps: 0,
    }),
    row({
      name: "hostile-large-equity",
      equity_micro: 1_000_000_000_000,
      static_ceiling_micro: 1_000_000_000_000,
      risk_budget_bps: 10_000,
      stop_loss_bps: 1,
      round_trip_cost_bps: 0,
    }),
    row({
      name: "hostile-large-returns",
      win_rate_bps: 5_000,
      avg_win_bps: 10_000,
      avg_loss_bps: 10_000,
      sample_count: 50,
    }),
    row({
      name: "risk-and-kelly-combined",
      ...KELLY_SUFFICIENT,
      risk_budget_bps: 200,
      stop_loss_bps: 1_200,
    }),
  ];
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sweepRows(): RiskBudgetKellyFixtureRow[] {
  const rand = seeded(0x5eed_1234);
  const int = (min: number, max: number): number => min + Math.floor(rand() * (max - min + 1));
  const rows: RiskBudgetKellyFixtureRow[] = [];
  for (let index = 0; index < 40; index += 1) {
    rows.push(
      row({
        name: `sweep-${String(index).padStart(3, "0")}`,
        equity_micro: int(0, 5_000_000_000),
        static_ceiling_micro: int(0, 2_000_000_000),
        risk_budget_bps: int(0, 5_000),
        stop_loss_bps: int(0, 3_000),
        round_trip_cost_bps: int(0, 500),
        fixed_overhead_micro: int(0, 50_000_000),
        win_rate_bps: int(0, 10_000),
        avg_win_bps: int(0, 5_000),
        avg_loss_bps: int(0, 5_000),
        kelly_fraction_bps: int(0, 10_000),
        sample_count: int(0, 60),
        min_samples: int(1, 30),
        min_scale_bps: int(0, 10_000),
        max_scale_bps: int(0, 15_000),
      }),
    );
  }
  return rows;
}

const rows = [...namedRows(), ...sweepRows()];
writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
process.stdout.write(`wrote ${rows.length} risk-budget-kelly cases to ${FIXTURE_PATH}\n`);
