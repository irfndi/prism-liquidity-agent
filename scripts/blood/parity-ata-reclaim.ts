// Parity family: guarded sub-dust burn eligibility
// (`native/blood/ata_reclaim_kernels.blood`).
//
// Two oracles checked over the same committed fixture table:
// - TS oracle: `scripts/blood/oracle-ata-reclaim.ts` (every fixture row is
//   recomputed from `engine/ata-dust-burn.ts` on each gate run — stale
//   fixtures fail)
// - Blood output from the `ata-reclaim` family
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { expectedOfOracleRow, expectedOfRow } from "./oracle-ata-reclaim.js";

const int = z.number().int();

const fixtureRowSchema = z.object({
  name: z.string(),
  enabled: z.boolean(),
  valuation_known: z.boolean(),
  dust_lamports: int,
  max_dust_lamports: int,
  dust_usd_micros: int,
  max_dust_usd_micros: int,
  is_major: z.boolean(),
  is_frozen: z.boolean(),
  token2022_safe: z.boolean(),
  in_open_position: z.boolean(),
  in_active_settlement: z.boolean(),
  in_pending_fee_conversion: z.boolean(),
  is_bot_managed: z.boolean(),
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
  if (!parsed.success) return [`ata-reclaim fixture malformed: ${parsed.error.message}`];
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
  if (!fixture.success) return [`ata-reclaim fixture malformed: ${fixture.error.message}`];
  const rows = z.array(oracleRowSchema).safeParse(JSON.parse(output));
  if (!rows.success) return [`ata-reclaim blood output malformed: ${rows.error.message}`];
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

export const ataReclaim = {
  id: "ata-reclaim",
  fixture: "fixtures/ata-reclaim-cases.json",
  checkFixture,
  compare,
};
