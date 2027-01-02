// Parity family: lifetime per-position rebalance-count cap
// (`native/blood/rebalance_count_cap_kernels.blood`, family
// `rebalance-count-cap`).
//
// Two oracles checked over the same committed fixture table:
// - TS oracle: `scripts/blood/oracle-rebalance-count-cap.ts` (every fixture row
//   is recomputed on each gate run — stale fixtures fail)
// - Blood output from the `rebalance-count-cap` family
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { expectedOfRow } from "./oracle-rebalance-count-cap.js";

const int = z.number().int();

const fixtureRowSchema = z.object({
  name: z.string(),
  action_code: int,
  rebalance_count: int,
  max_rebalances: int,
  expected_blocked: z.boolean(),
});

const bloodRowSchema = z.object({
  name: z.string(),
  blocked: z.boolean(),
  action_code: int,
  rebalance_count: int,
  max_rebalances: int,
});

const fixtureSchema = z.object({ cases: z.array(fixtureRowSchema).min(1) });

function checkFixture(text: string): Diff[] {
  const parsed = fixtureSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`rebalance-count-cap fixture malformed: ${parsed.error.message}`];
  const diffs: Diff[] = [];
  for (const row of parsed.data.cases) {
    const want = expectedOfRow(row);
    if (want.blocked !== row.expected_blocked) {
      diffs.push(`${row.name}.blocked: TS now ${want.blocked}, fixture ${row.expected_blocked}`);
    }
  }
  return diffs;
}

function compare(text: string, output: string): Diff[] {
  const fixture = fixtureSchema.safeParse(JSON.parse(text));
  if (!fixture.success) return [`rebalance-count-cap fixture malformed: ${fixture.error.message}`];
  const rows = z.array(bloodRowSchema).safeParse(JSON.parse(output));
  if (!rows.success) {
    return [`rebalance-count-cap blood output malformed: ${rows.error.message}`];
  }
  if (rows.data.length !== fixture.data.cases.length) {
    return [`row count blood=${rows.data.length} fixture=${fixture.data.cases.length}`];
  }
  return fixture.data.cases.flatMap((row, index) => {
    const got = rows.data[index];
    if (got?.name !== row.name) return [`${row.name}: row ${index} is ${got?.name}`];
    const want = expectedOfRow(row);
    const diffs: Diff[] = [];
    if (got.blocked !== want.blocked) {
      diffs.push(`${row.name}.blocked: blood ${got.blocked} ts ${want.blocked}`);
    }
    if (
      got.action_code !== row.action_code ||
      got.rebalance_count !== row.rebalance_count ||
      got.max_rebalances !== row.max_rebalances
    ) {
      diffs.push(`${row.name}: blood echoed different integer inputs`);
    }
    return diffs;
  });
}

export const rebalanceCountCap = {
  id: "rebalance-count-cap",
  fixture: "fixtures/rebalance-count-cap-cases.json",
  checkFixture,
  compare,
};
