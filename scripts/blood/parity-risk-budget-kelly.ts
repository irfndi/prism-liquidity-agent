// Parity family: LP risk-budget + fractional-Kelly sizing integer kernel
// (`native/blood/risk_budget_kelly_kernels.blood`).
//
// Three oracles checked over the same committed fixture table:
// - TS oracle: `computeRiskBudgetKellyInteger` in `engine/lp-sizing-integer.ts`
//   (every fixture row is recomputed on each gate run — stale fixtures fail)
// - Lean twin: `prism-kernels risk_budget_kelly` when the Lean binary is
//   available (skipped — not failed — when it is absent, matching the Lean
//   harness)
// - Blood output from the `risk-budget-kelly` family
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expectedOfOracleRow,
  expectedOfRow,
  leanCallArgs,
  type RiskBudgetKellyFixtureRow,
  type RiskBudgetKellyOracleRow,
} from "./oracle-risk-budget-kelly.js";

const int = z.number().int();

export const riskBudgetKellyFixtureRowSchema = z.object({
  name: z.string(),
  equity_micro: int,
  static_ceiling_micro: int,
  risk_budget_bps: int,
  stop_loss_bps: int,
  round_trip_cost_bps: int,
  fixed_overhead_micro: int,
  win_rate_bps: int,
  avg_win_bps: int,
  avg_loss_bps: int,
  kelly_fraction_bps: int,
  sample_count: int,
  min_samples: int,
  min_scale_bps: int,
  max_scale_bps: int,
  expected_risk_budget_size_micro_usd: int,
  expected_kelly_multiplier_bps: int,
  expected_final_size_micro_usd: int,
});

const oracleRowSchema = z.object({
  name: z.string(),
  risk_budget_size_micro_usd: int,
  kelly_multiplier_bps: int,
  final_size_micro_usd: int,
});

const fixtureSchema = z.object({
  cases: z.array(riskBudgetKellyFixtureRowSchema).min(1),
});

const LAKE_EXE = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/lean/.lake/build/bin/prism-kernels",
);

let resolvedLeanBin: string | undefined | null = null;

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveLeanBin(): string | undefined {
  if (resolvedLeanBin !== null) return resolvedLeanBin;
  const explicit = process.env.LEAN_BIN;
  if (explicit !== undefined) {
    resolvedLeanBin = existsSync(explicit) ? explicit : undefined;
    return resolvedLeanBin;
  }
  resolvedLeanBin = existsSync(LAKE_EXE) ? LAKE_EXE : onPath("prism-kernels");
  return resolvedLeanBin;
}

/** Lean probe output: `riskBudgetSize|kellyMultiplier|finalSize`. */
function leanDiffs(row: RiskBudgetKellyFixtureRow): Diff[] {
  const leanBin = resolveLeanBin();
  if (leanBin === undefined) return [];
  const text = execFileSync(leanBin, ["risk_budget_kelly", ...leanCallArgs(row)], {
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
  const parts = text.split("|");
  if (parts.length !== 3) return [`${row.name}: unexpected Lean output ${parts.join("|")}`];
  const want = expectedOfRow(row);
  const got = {
    risk: Number(parts[0]),
    multiplier: Number(parts[1]),
    final: Number(parts[2]),
  };
  const diffs: Diff[] = [];
  if (got.risk !== want.riskBudgetSizeMicroUsd)
    diffs.push(`${row.name}: lean risk ${got.risk} ts ${want.riskBudgetSizeMicroUsd}`);
  if (got.multiplier !== want.kellyMultiplierBps)
    diffs.push(`${row.name}: lean multiplier ${got.multiplier} ts ${want.kellyMultiplierBps}`);
  if (got.final !== want.finalSizeMicroUsd)
    diffs.push(`${row.name}: lean final ${got.final} ts ${want.finalSizeMicroUsd}`);
  return diffs;
}

function checkFixture(text: string): Diff[] {
  const parsed = fixtureSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`risk-budget-kelly fixture malformed: ${parsed.error.message}`];
  const diffs: Diff[] = [];
  for (const row of parsed.data.cases) {
    const want = expectedOfRow(row);
    const stored = {
      riskBudgetSizeMicroUsd: row.expected_risk_budget_size_micro_usd,
      kellyMultiplierBps: row.expected_kelly_multiplier_bps,
      finalSizeMicroUsd: row.expected_final_size_micro_usd,
    };
    const committed: ReadonlyArray<readonly [string, number, number]> = [
      ["riskBudgetSizeMicroUsd", want.riskBudgetSizeMicroUsd, stored.riskBudgetSizeMicroUsd],
      ["kellyMultiplierBps", want.kellyMultiplierBps, stored.kellyMultiplierBps],
      ["finalSizeMicroUsd", want.finalSizeMicroUsd, stored.finalSizeMicroUsd],
    ];
    for (const [key, computed, fixture] of committed) {
      if (computed !== fixture) {
        diffs.push(`${row.name}.${key}: TS now ${computed}, fixture ${fixture}`);
      }
    }
    diffs.push(...leanDiffs(row));
  }
  return diffs;
}

function compare(text: string, output: string): Diff[] {
  const fixture = fixtureSchema.safeParse(JSON.parse(text));
  if (!fixture.success) return [`risk-budget-kelly fixture malformed: ${fixture.error.message}`];
  const rows = z.array(oracleRowSchema).safeParse(JSON.parse(output));
  if (!rows.success) {
    return [`risk-budget-kelly blood output malformed: ${rows.error.message}`];
  }
  if (rows.data.length !== fixture.data.cases.length) {
    return [`row count blood=${rows.data.length} fixture=${fixture.data.cases.length}`];
  }
  return fixture.data.cases.flatMap((row, index) => {
    const got: RiskBudgetKellyOracleRow | undefined = rows.data[index];
    if (got?.name !== row.name) return [`${row.name}: row ${index} is ${got?.name}`];
    const want = expectedOfRow(row);
    const gotExpected = expectedOfOracleRow(got);
    const diffs: Diff[] = [];
    const fields: ReadonlyArray<readonly [string, number, number]> = [
      ["riskBudgetSizeMicroUsd", gotExpected.riskBudgetSizeMicroUsd, want.riskBudgetSizeMicroUsd],
      ["kellyMultiplierBps", gotExpected.kellyMultiplierBps, want.kellyMultiplierBps],
      ["finalSizeMicroUsd", gotExpected.finalSizeMicroUsd, want.finalSizeMicroUsd],
    ];
    for (const [key, blood, ts] of fields) {
      if (blood !== ts) diffs.push(`${row.name}.${key}: blood ${blood} ts ${ts}`);
    }
    if (gotExpected.kellyMultiplierBps > 10_000) {
      diffs.push(`${row.name}.kellyMultiplierBps: blood ${gotExpected.kellyMultiplierBps} > 10000`);
    }
    if (gotExpected.finalSizeMicroUsd > row.static_ceiling_micro) {
      diffs.push(
        `${row.name}.finalSizeMicroUsd: blood ${gotExpected.finalSizeMicroUsd} > ceiling ${row.static_ceiling_micro}`,
      );
    }
    return diffs;
  });
}

export const riskBudgetKelly = {
  id: "risk-budget-kelly",
  fixture: "fixtures/risk-budget-kelly-cases.json",
  checkFixture,
  compare,
};
