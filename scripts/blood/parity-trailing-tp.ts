// Parity family: positive-PnL-floored trailing take-profit (`trailing-tp`).
//
// The integer family is the cents/bps projection of
// `evaluateTrailingTakeProfit` (`engine/trailing-tp.ts`); the live call site
// still passes floats, so this family is fixture-covered and unwired. The
// committed fixture expected columns and `scripts/blood/oracle-trailing-tp.ts`
// are the frozen contract.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { trailingTpKernelRow } from "./oracle-trailing-tp.js";

const trailingTpCase = z.object({
  name: z.string(),
  basis_usable: z.boolean(),
  min_net_known: z.boolean(),
  deposited_cents: z.number().int().nonnegative(),
  current_cents: z.number().int().nonnegative(),
  peak_cents: z.number().int().nonnegative(),
  activation_bps: z.number().int().nonnegative(),
  drop_bps: z.number().int().nonnegative(),
  min_net_cents: z.number().int().nonnegative(),
  expected_armed: z.boolean(),
  expected_exit: z.boolean(),
});

const trailingTpRow = z.object({
  name: z.string(),
  armed: z.boolean(),
  exit: z.boolean(),
});

type TrailingTpRow = z.infer<typeof trailingTpRow>;

const trailingTp = {
  id: "trailing-tp",
  fixture: "fixtures/trailing-tp-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(trailingTpCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`trailing-tp fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = trailingTpKernelRow(c);
      if (want.armed !== c.expected_armed) {
        stale.push(
          `${c.name}.expected_armed: rule now ${String(want.armed)}, fixture ${String(c.expected_armed)}`,
        );
      }
      if (want.exit !== c.expected_exit) {
        stale.push(
          `${c.name}.expected_exit: rule now ${String(want.exit)}, fixture ${String(c.expected_exit)}`,
        );
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(trailingTpCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(trailingTpRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`trailing-tp blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: TrailingTpRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const diffs: Diff[] = [];
      if (got.armed !== c.expected_armed) {
        diffs.push(
          `${c.name}.armed: blood ${String(got.armed)} fixture ${String(c.expected_armed)}`,
        );
      }
      if (got.exit !== c.expected_exit) {
        diffs.push(`${c.name}.exit: blood ${String(got.exit)} fixture ${String(c.expected_exit)}`);
      }
      return diffs;
    });
  },
};

export { trailingTp };
