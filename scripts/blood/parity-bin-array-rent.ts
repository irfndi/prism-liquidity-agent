// Parity family: hard pre-entry new-bin-array rent abort
// (`native/blood/bin_array_rent_kernels.blood`, family `bin-array-rent`).
//
// Two oracles checked over the same committed fixture table:
// - TS oracle: `scripts/blood/oracle-bin-array-rent.ts` (every fixture row is
//   recomputed on each gate run — stale fixtures fail)
// - Blood output from the `bin-array-rent` family
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { expectedOfRow } from "./oracle-bin-array-rent.js";

const int = z.number().int();

const fixtureRowSchema = z.object({
  name: z.string(),
  enabled: z.boolean(),
  new_bin_array_count: int,
  expected_abort: z.boolean(),
  expected_rent_lamports: int,
});

const bloodRowSchema = z.object({
  name: z.string(),
  abort: z.boolean(),
  rent_lamports: int,
});

const fixtureSchema = z.object({ cases: z.array(fixtureRowSchema).min(1) });

function checkFixture(text: string): Diff[] {
  const parsed = fixtureSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`bin-array-rent fixture malformed: ${parsed.error.message}`];
  const diffs: Diff[] = [];
  for (const row of parsed.data.cases) {
    const want = expectedOfRow(row);
    if (want.abort !== row.expected_abort) {
      diffs.push(`${row.name}.abort: TS now ${want.abort}, fixture ${row.expected_abort}`);
    }
    if (want.rentLamports !== row.expected_rent_lamports) {
      diffs.push(
        `${row.name}.rentLamports: TS now ${want.rentLamports}, fixture ${row.expected_rent_lamports}`,
      );
    }
  }
  return diffs;
}

function compare(text: string, output: string): Diff[] {
  const fixture = fixtureSchema.safeParse(JSON.parse(text));
  if (!fixture.success) return [`bin-array-rent fixture malformed: ${fixture.error.message}`];
  const rows = z.array(bloodRowSchema).safeParse(JSON.parse(output));
  if (!rows.success) return [`bin-array-rent blood output malformed: ${rows.error.message}`];
  if (rows.data.length !== fixture.data.cases.length) {
    return [`row count blood=${rows.data.length} fixture=${fixture.data.cases.length}`];
  }
  return fixture.data.cases.flatMap((row, index) => {
    const got = rows.data[index];
    if (got?.name !== row.name) return [`${row.name}: row ${index} is ${got?.name}`];
    const want = expectedOfRow(row);
    const diffs: Diff[] = [];
    if (got.abort !== want.abort) {
      diffs.push(`${row.name}.abort: blood ${got.abort} ts ${want.abort}`);
    }
    if (got.rent_lamports !== want.rentLamports) {
      diffs.push(`${row.name}.rentLamports: blood ${got.rent_lamports} ts ${want.rentLamports}`);
    }
    return diffs;
  });
}

export const binArrayRent = {
  id: "bin-array-rent",
  fixture: "fixtures/bin-array-rent-cases.json",
  checkFixture,
  compare,
};
