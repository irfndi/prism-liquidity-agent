// Parity family: Wave 5 `quote-allowlist` entry gate
// (`native/blood/quote_allowlist_kernels.blood`).
//
// Two oracles checked over the same committed fixture table:
// - TS oracle: `scripts/blood/oracle-quote-allowlist.ts` (every fixture row is
//   recomputed on each gate run — stale fixtures fail)
// - Blood output from the `quote-allowlist` family
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { expectedOfOracleRow, expectedOfRow } from "./oracle-quote-allowlist.js";

const int = z.number().int();

const fixtureRowSchema = z.object({
  name: z.string(),
  token_x: z.string(),
  token_y: z.string(),
  allowed_quote_mints: z.array(z.string()),
  expected_allowed: z.boolean(),
  expected_code: int,
});

const oracleRowSchema = z.object({
  name: z.string(),
  allowed: z.boolean(),
  code: int,
});

const fixtureSchema = z.object({ cases: z.array(fixtureRowSchema).min(1) });

function checkFixture(text: string): Diff[] {
  const parsed = fixtureSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`quote-allowlist fixture malformed: ${parsed.error.message}`];
  const diffs: Diff[] = [];
  for (const row of parsed.data.cases) {
    const want = expectedOfRow(row);
    if (want.allowed !== row.expected_allowed) {
      diffs.push(`${row.name}.allowed: TS now ${want.allowed}, fixture ${row.expected_allowed}`);
    }
    if (want.code !== row.expected_code) {
      diffs.push(`${row.name}.code: TS now ${want.code}, fixture ${row.expected_code}`);
    }
  }
  return diffs;
}

function compare(text: string, output: string): Diff[] {
  const fixture = fixtureSchema.safeParse(JSON.parse(text));
  if (!fixture.success) return [`quote-allowlist fixture malformed: ${fixture.error.message}`];
  const rows = z.array(oracleRowSchema).safeParse(JSON.parse(output));
  if (!rows.success) return [`quote-allowlist blood output malformed: ${rows.error.message}`];
  if (rows.data.length !== fixture.data.cases.length) {
    return [`row count blood=${rows.data.length} fixture=${fixture.data.cases.length}`];
  }
  return fixture.data.cases.flatMap((row, index) => {
    const got = rows.data[index];
    if (got?.name !== row.name) return [`${row.name}: row ${index} is ${got?.name}`];
    const want = expectedOfRow(row);
    const blood = expectedOfOracleRow(got);
    const diffs: Diff[] = [];
    if (blood.allowed !== want.allowed) {
      diffs.push(`${row.name}.allowed: blood ${blood.allowed} ts ${want.allowed}`);
    }
    if (blood.code !== want.code) {
      diffs.push(`${row.name}.code: blood ${blood.code} ts ${want.code}`);
    }
    return diffs;
  });
}

export const quoteAllowlist = {
  id: "quote-allowlist",
  fixture: "fixtures/quote-allowlist-cases.json",
  checkFixture,
  compare,
};
