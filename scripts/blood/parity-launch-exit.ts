// Parity family: launch-mode exit kernels (`launch-exit`).
//
// The five independent launch exit rules from `launchPositionExit`
// (`engine/blood-launch-exit-kernels.ts`), projected to integer cents / bps /
// ms. The committed fixture expected columns and
// `scripts/blood/oracle-launch-exit.ts` are the frozen contract; the live call
// site now dispatches this family through the shared Blood primary path.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { launchExitKernelRow } from "./oracle-launch-exit.js";

const launchExitCase = z.object({
  name: z.string(),
  peak_fees_known: z.boolean(),
  current_fees_known: z.boolean(),
  drawdown_peak_known: z.boolean(),
  fee_il_exit_fires: z.boolean(),
  stale_out_of_range: z.boolean(),
  stale_fees_fresh: z.boolean(),
  now_ms: z.number().int().nonnegative(),
  created_at_ms: z.number().int().nonnegative(),
  timebox_ms: z.number().int().nonnegative(),
  peak_fees_cents: z.number().int().nonnegative(),
  current_fees_cents: z.number().int().nonnegative(),
  volume_decay_bps: z.number().int().nonnegative(),
  peak_value_cents: z.number().int().nonnegative(),
  current_value_cents: z.number().int().nonnegative(),
  drawdown_bps: z.number().int().nonnegative(),
  stale_oor_since_ms: z.number().int().nonnegative(),
  stale_exit_minutes: z.number().int().nonnegative(),
  expected_reason: z.number().int().min(0).max(5),
  expected_exit: z.boolean(),
});

const launchExitRow = z.object({
  name: z.string(),
  exit: z.boolean(),
  reason: z.number().int().min(0).max(5),
});

type LaunchExitRow = z.infer<typeof launchExitRow>;

const launchExit = {
  id: "launch-exit",
  fixture: "fixtures/launch-exit-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(launchExitCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`launch-exit fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = launchExitKernelRow(c);
      if (want.reason !== c.expected_reason) {
        stale.push(
          `${c.name}.expected_reason: rule now ${want.reason}, fixture ${c.expected_reason}`,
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
    const cases = z.object({ cases: z.array(launchExitCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(launchExitRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`launch-exit blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: LaunchExitRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const diffs: Diff[] = [];
      if (got.exit !== c.expected_exit) {
        diffs.push(`${c.name}.exit: blood ${String(got.exit)} fixture ${String(c.expected_exit)}`);
      }
      if (got.reason !== c.expected_reason) {
        diffs.push(`${c.name}.reason: blood ${got.reason} fixture ${c.expected_reason}`);
      }
      return diffs;
    });
  },
};

export { launchExit };
