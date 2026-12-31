// Parity family: Wave 5 `net-ev` entry veto kernel
// (`native/blood/net_ev_kernels.blood`).
//
// Two oracles checked over the same committed fixture table:
// - TS oracle: `scripts/blood/oracle-net-ev.ts` (every fixture row is
//   recomputed on each gate run — stale fixtures fail)
// - Blood output from the `net-ev` family
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { expectedOfOracleRow, expectedOfRow } from "./oracle-net-ev.js";

const int = z.number().int();

const fixtureRowSchema = z.object({
  name: z.string(),
  fee_capture_micro: int.nullable(),
  il_micro: int.nullable(),
  round_trip_cost_micro: int.nullable(),
  min_net_micro: int,
  min_fee_to_cost_ratio_bps: int,
  expected_outcome: int,
  expected_net_ev_micro: int,
});

const oracleRowSchema = z.object({
  name: z.string(),
  outcome: int,
  net_ev_micro: int,
});

const fixtureSchema = z.object({ cases: z.array(fixtureRowSchema).min(1) });

function checkFixture(text: string): Diff[] {
  const parsed = fixtureSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`net-ev fixture malformed: ${parsed.error.message}`];
  const diffs: Diff[] = [];
  for (const row of parsed.data.cases) {
    const want = expectedOfRow(row);
    if (want.outcome !== row.expected_outcome) {
      diffs.push(`${row.name}.outcome: TS now ${want.outcome}, fixture ${row.expected_outcome}`);
    }
    if (want.netEvMicro !== row.expected_net_ev_micro) {
      diffs.push(
        `${row.name}.netEvMicro: TS now ${want.netEvMicro}, fixture ${row.expected_net_ev_micro}`,
      );
    }
  }
  return diffs;
}

function compare(text: string, output: string): Diff[] {
  const fixture = fixtureSchema.safeParse(JSON.parse(text));
  if (!fixture.success) return [`net-ev fixture malformed: ${fixture.error.message}`];
  const rows = z.array(oracleRowSchema).safeParse(JSON.parse(output));
  if (!rows.success) return [`net-ev blood output malformed: ${rows.error.message}`];
  if (rows.data.length !== fixture.data.cases.length) {
    return [`row count blood=${rows.data.length} fixture=${fixture.data.cases.length}`];
  }
  return fixture.data.cases.flatMap((row, index) => {
    const got = rows.data[index];
    if (got?.name !== row.name) return [`${row.name}: row ${index} is ${got?.name}`];
    const want = expectedOfRow(row);
    const blood = expectedOfOracleRow(got);
    const diffs: Diff[] = [];
    if (blood.outcome !== want.outcome) {
      diffs.push(`${row.name}.outcome: blood ${blood.outcome} ts ${want.outcome}`);
    }
    if (blood.netEvMicro !== want.netEvMicro) {
      diffs.push(`${row.name}.netEvMicro: blood ${blood.netEvMicro} ts ${want.netEvMicro}`);
    }
    return diffs;
  });
}

export const netEv = {
  id: "net-ev",
  fixture: "fixtures/net-ev-cases.json",
  checkFixture,
  compare,
};
