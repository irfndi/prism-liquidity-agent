// Parity family: rebalance crystallization debit and recovery-force kernels (W11).
//
// Expected columns come from the frozen fixture-authoring copy
// (`scripts/blood/oracle-rebalance-force.ts`); the production TypeScript
// mirrors were retired when the family became Blood primary (Phase 4 batch
// 19). Fixtures come from `scripts/blood/gen-rebalance-force-fixtures.ts`.
// Extracted from parity.ts to keep that gate file under the repository
// file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  adjustedRebalanceBenefitUsdOracle,
  phase2RebalanceVerdictOracle,
} from "./oracle-rebalance-force.js";

const signedInt = z.number().int();
const nonNegInt = z.number().int().nonnegative();
const probability = z.number().min(0).max(1);

const adjustedBenefitCase = z.object({
  name: z.string(),
  net_cents: signedInt,
  factor_bps: z.number().int().max(20_000),
  crystallized_cents: signedInt,
  expected_cents: nonNegInt,
});

const benefitOkCase = z.object({
  name: z.string(),
  net_cents: signedInt,
  factor_bps: z.number().int().max(20_000),
  crystallized_cents: signedInt,
  min_benefit_cents: nonNegInt,
  expected_ok: z.boolean(),
});

const forceOkCase = z.object({
  name: z.string(),
  net_benefit_cents: signedInt,
  recovery_prob: probability,
  force_threshold: probability,
  force_eligible: z.boolean(),
  expected_force: z.boolean(),
});

const rebalanceForceFixture = z.object({
  adjusted_benefit: z.array(adjustedBenefitCase).min(1),
  benefit_ok: z.array(benefitOkCase).min(1),
  force_ok: z.array(forceOkCase).min(1),
});

const adjustedBenefitRow = z.object({
  family: z.literal("adjusted_benefit"),
  name: z.string(),
  cents: nonNegInt,
});
const benefitOkRow = z.object({
  family: z.literal("benefit_ok"),
  name: z.string(),
  ok: z.boolean(),
});
const forceOkRow = z.object({
  family: z.literal("force_ok"),
  name: z.string(),
  force: z.boolean(),
});

const rebalanceForceRow = z.discriminatedUnion("family", [
  adjustedBenefitRow,
  benefitOkRow,
  forceOkRow,
]);

type AdjustedBenefitCase = z.infer<typeof adjustedBenefitCase>;
type BenefitOkCase = z.infer<typeof benefitOkCase>;
type ForceOkCase = z.infer<typeof forceOkCase>;
type RebalanceForceFixture = z.infer<typeof rebalanceForceFixture>;
type RebalanceForceRow = z.infer<typeof rebalanceForceRow>;

function adjustedBenefitExpect(c: AdjustedBenefitCase): number {
  const usd = adjustedRebalanceBenefitUsdOracle(
    c.net_cents / 100,
    c.crystallized_cents / 100,
    c.factor_bps / 10_000,
  );
  // The debit floors to whole cents, so the integer cents result is the
  // ceiling of the TS dollar result × 100 (strict boundaries stay exact).
  return Math.max(0, Math.ceil(usd * 100 - 1e-6));
}

function benefitOkExpect(c: BenefitOkCase): boolean {
  const adjusted = adjustedRebalanceBenefitUsdOracle(
    c.net_cents / 100,
    c.crystallized_cents / 100,
    c.factor_bps / 10_000,
  );
  const minUsd = c.min_benefit_cents / 100;
  // Strict `>` boundary: the grid's smallest non-zero gap is 1e-6 USD, so a
  // 1e-7 tolerance only absorbs float noise on exact equality.
  return adjusted - minUsd > 1e-7;
}

function forceEligibleExpect(c: ForceOkCase): boolean {
  // Threshold <= 0 disables the force path entirely: eligibility requires a
  // finite positive threshold, so recoveryProb 0 at threshold 0 is NOT eligible.
  return c.force_threshold > 0 && c.recovery_prob <= c.force_threshold;
}

function forceExpect(c: ForceOkCase): boolean {
  return (
    phase2RebalanceVerdictOracle({
      adjustedNetBenefitUsd: c.net_benefit_cents / 100,
      effectiveMinNetBenefitUsd: 0,
      recoveryProb: c.recovery_prob,
      forceThreshold: c.force_threshold,
    }) === "force"
  );
}

function checkFixtureText(f: RebalanceForceFixture): Diff[] {
  const stale: Diff[] = [];
  for (const c of f.adjusted_benefit) {
    const want = adjustedBenefitExpect(c);
    if (want !== c.expected_cents) {
      stale.push(`${c.name}.expected_cents: TS now ${want}, fixture ${c.expected_cents}`);
    }
  }
  for (const c of f.benefit_ok) {
    const want = benefitOkExpect(c);
    if (want !== c.expected_ok) {
      stale.push(`${c.name}.expected_ok: TS now ${String(want)}, fixture ${String(c.expected_ok)}`);
    }
  }
  for (const c of f.force_ok) {
    const eligible = forceEligibleExpect(c);
    if (eligible !== c.force_eligible) {
      stale.push(
        `${c.name}.force_eligible: TS now ${String(eligible)}, fixture ${String(c.force_eligible)}`,
      );
    }
    const want = forceExpect(c);
    if (want !== c.expected_force) {
      stale.push(
        `${c.name}.expected_force: TS now ${String(want)}, fixture ${String(c.expected_force)}`,
      );
    }
  }
  return stale;
}

function rowMismatch(name: string, got: RebalanceForceRow | undefined, index: number): Diff {
  if (got === undefined) return `${name}: row ${index} missing`;
  return `${name}: row ${index} is ${got.family}:${got.name}`;
}

function compareAdjustedBenefit(
  cases: ReadonlyArray<AdjustedBenefitCase>,
  rows: ReadonlyArray<RebalanceForceRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "adjusted_benefit" || got.name !== c.name) {
      diffs.push(rowMismatch(c.name, got, current));
      continue;
    }
    const want = adjustedBenefitExpect(c);
    if (got.cents !== want) diffs.push(`${c.name}.cents: blood ${got.cents} ts ${want}`);
  }
  return index;
}

function compareBenefitOk(
  cases: ReadonlyArray<BenefitOkCase>,
  rows: ReadonlyArray<RebalanceForceRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "benefit_ok" || got.name !== c.name) {
      diffs.push(rowMismatch(c.name, got, current));
      continue;
    }
    const want = benefitOkExpect(c);
    if (got.ok !== want) diffs.push(`${c.name}.ok: blood ${String(got.ok)} ts ${String(want)}`);
  }
  return index;
}

function compareForceOk(
  cases: ReadonlyArray<ForceOkCase>,
  rows: ReadonlyArray<RebalanceForceRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "force_ok" || got.name !== c.name) {
      diffs.push(rowMismatch(c.name, got, current));
      continue;
    }
    const want = forceExpect(c);
    if (got.force !== want) {
      diffs.push(`${c.name}.force: blood ${String(got.force)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareRows(f: RebalanceForceFixture, rows: ReadonlyArray<RebalanceForceRow>): Diff[] {
  const expectedCount = f.adjusted_benefit.length + f.benefit_ok.length + f.force_ok.length;
  if (rows.length !== expectedCount) {
    return [`row count blood=${rows.length} fixture=${expectedCount}`];
  }
  const diffs: Diff[] = [];
  let index = 0;
  index = compareAdjustedBenefit(f.adjusted_benefit, rows, index, diffs);
  index = compareBenefitOk(f.benefit_ok, rows, index, diffs);
  compareForceOk(f.force_ok, rows, index, diffs);
  return diffs;
}

const rebalanceForce = {
  id: "rebalance-force",
  fixture: "fixtures/rebalance-force-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = rebalanceForceFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`rebalance-force fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = rebalanceForceFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`rebalance-force fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(rebalanceForceRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`rebalance-force blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { rebalanceForce };
