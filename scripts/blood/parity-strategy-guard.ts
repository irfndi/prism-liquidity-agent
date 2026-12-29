// Parity family: prismd strategy guard kernels.
//
// The drift and paper fee-accrual predicates are Blood-primary with their
// TypeScript twins retired (Phase 4 batch 12): the committed fixture's expected
// values are the frozen oracle for all three: `drift_rejects`, `fee_known` and
// `accrual_allowed` are Blood primary and the live TS twins are retired.
// Fixtures come from `scripts/blood/gen-strategy-guard-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { measuredFeesReplay } from "../../engine/fee-known-replay.js";

const driftCase = z.object({
  name: z.string(),
  neg: z.boolean(),
  mag: z.number().int().min(0),
  floor_mag: z.number().int().min(0),
  expected_rejects: z.boolean(),
});

const feeKnownCase = z.object({
  name: z.string(),
  provenance: z.enum(["datapi", "geckoterminal", "heuristic", "unknown"]),
  expected_known: z.boolean(),
});

const accrualCase = z.object({
  name: z.string(),
  paper: z.boolean(),
  onchain: z.boolean(),
  datapi: z.boolean(),
  expected_allowed: z.boolean(),
});

const strategyGuardFixture = z.object({
  drift: z.array(driftCase).min(1),
  fee_known: z.array(feeKnownCase).min(1),
  accrual: z.array(accrualCase).min(1),
});

const strategyGuardRow = z.object({
  family: z.enum(["drift_rejects", "fee_known", "accrual_allowed"]),
  name: z.string(),
  verdict: z.boolean(),
});

type FeeKnownCase = z.infer<typeof feeKnownCase>;
type StrategyGuardFixture = z.infer<typeof strategyGuardFixture>;
type StrategyGuardRow = z.infer<typeof strategyGuardRow>;

function checkFeeKnownRow(c: FeeKnownCase): Diff[] {
  const want = measuredFeesReplay(c.provenance);
  return want === c.expected_known
    ? []
    : [`${c.name}.expected_known: fixture ${c.expected_known} ts ${want}`];
}

function compareRows(f: StrategyGuardFixture, rows: ReadonlyArray<StrategyGuardRow>): Diff[] {
  const expected: StrategyGuardRow[] = [
    ...f.drift.map((c) => ({
      family: "drift_rejects" as const,
      name: c.name,
      verdict: c.expected_rejects,
    })),
    ...f.fee_known.map((c) => ({
      family: "fee_known" as const,
      name: c.name,
      verdict: c.expected_known,
    })),
    ...f.accrual.map((c) => ({
      family: "accrual_allowed" as const,
      name: c.name,
      verdict: c.expected_allowed,
    })),
  ];
  if (rows.length !== expected.length) {
    return [`row count blood=${rows.length} fixture=${expected.length}`];
  }
  const diffs: Diff[] = [];
  for (let index = 0; index < expected.length; index += 1) {
    const want = expected[index]!;
    const got = rows[index];
    if (got === undefined || got.family !== want.family || got.name !== want.name) {
      diffs.push(`${want.name}: row ${index} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (got.verdict !== want.verdict) {
      diffs.push(`${want.name}.verdict: blood ${got.verdict} ts ${want.verdict}`);
    }
  }
  return diffs;
}

const strategyGuard = {
  id: "strategy-guards",
  fixture: "fixtures/strategy-guard-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = strategyGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`strategy-guard fixture malformed: ${parsed.error.message}`];
    return parsed.data.fee_known.flatMap(checkFeeKnownRow);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = strategyGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`strategy-guard fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(strategyGuardRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`strategy-guard blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { strategyGuard };
