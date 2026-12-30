// Parity family: normal-lane 1h fee-decay EXIT (#575, `fee-decay` family).
//
// The live decision predicate was retired from production in the Phase 4
// `fee-decay` slice when the family became Blood primary; the synchronous
// offline replay copy lives in `scripts/blood/oracle-replay-fee-decay.ts`. The committed
// fixture expected columns and `scripts/blood/oracle-fee-decay.ts` are the
// frozen contract.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { feeDecayKernelRow } from "./oracle-fee-decay.js";

const feeDecayCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  normal_lane: z.boolean(),
  measured: z.boolean(),
  hold_bias: z.boolean(),
  in_range_non_underwater: z.boolean(),
  age_ms: z.number().int().nonnegative(),
  min_age_ms: z.number().int().nonnegative(),
  prev_peak_cents: z.number().int().nonnegative(),
  current_cents: z.number().int().nonnegative(),
  decay_bps: z.number().int().nonnegative(),
  expected_peak_cents: z.number().int().nonnegative(),
  expected_fires: z.boolean(),
});

const feeDecayRow = z.object({
  name: z.string(),
  peakCents: z.number().int().nonnegative(),
  fires: z.boolean(),
});

type FeeDecayRow = z.infer<typeof feeDecayRow>;

const feeDecay = {
  id: "fee-decay",
  fixture: "fixtures/fee-decay-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(feeDecayCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`fee-decay fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = feeDecayKernelRow(c);
      if (want.peakCents !== c.expected_peak_cents) {
        stale.push(
          `${c.name}.expected_peak_cents: rule now ${want.peakCents}, fixture ${c.expected_peak_cents}`,
        );
      }
      if (want.fires !== c.expected_fires) {
        stale.push(
          `${c.name}.expected_fires: rule now ${String(want.fires)}, fixture ${String(c.expected_fires)}`,
        );
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(feeDecayCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(feeDecayRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`fee-decay blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: FeeDecayRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const diffs: Diff[] = [];
      if (got.peakCents !== c.expected_peak_cents) {
        diffs.push(`${c.name}.peakCents: blood ${got.peakCents} fixture ${c.expected_peak_cents}`);
      }
      if (got.fires !== c.expected_fires) {
        diffs.push(
          `${c.name}.fires: blood ${String(got.fires)} fixture ${String(c.expected_fires)}`,
        );
      }
      return diffs;
    });
  },
};

export { feeDecay };
