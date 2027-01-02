// Parity family: auto-learning dev-blocklist on a confirmed rug
// (`dev-blocklist` family). The TS source of truth is
// `evaluateDevBlocklistQuarantine` in `engine/dev-blocklist.ts`; the Lean twins
// are `dev_blocklist_*` and this module diffs the Blood port against the
// committed fixture table.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { devBlocklistKernelRow } from "./oracle-dev-blocklist.js";

const devBlocklistCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  confirmed_rug: z.boolean(),
  deployer_known: z.boolean(),
  manually_allowlisted: z.boolean(),
  is_major_or_system: z.boolean(),
  now_ms: z.number().int().nonnegative(),
  ttl_ms: z.number().int().nonnegative(),
  existing_expires_at_ms: z.number().int().nonnegative(),
  expected_quarantine: z.boolean(),
  expected_new_expires_at_ms: z.number().int().nonnegative(),
});

const devBlocklistRow = z.object({
  name: z.string(),
  quarantine: z.boolean(),
  newExpiresAtMs: z.number().int().nonnegative(),
});

type DevBlocklistRow = z.infer<typeof devBlocklistRow>;

const devBlocklist = {
  id: "dev-blocklist",
  fixture: "fixtures/dev-blocklist-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z
      .object({ cases: z.array(devBlocklistCase).min(1) })
      .safeParse(JSON.parse(text));
    if (!parsed.success) return [`dev-blocklist fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = devBlocklistKernelRow(c);
      if (want.quarantine !== c.expected_quarantine) {
        stale.push(
          `${c.name}.expected_quarantine: rule now ${String(want.quarantine)}, fixture ${String(c.expected_quarantine)}`,
        );
      }
      if (want.newExpiresAtMs !== c.expected_new_expires_at_ms) {
        stale.push(
          `${c.name}.expected_new_expires_at_ms: rule now ${want.newExpiresAtMs}, fixture ${c.expected_new_expires_at_ms}`,
        );
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(devBlocklistCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(devBlocklistRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`dev-blocklist blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: DevBlocklistRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const diffs: Diff[] = [];
      if (got.quarantine !== c.expected_quarantine) {
        diffs.push(
          `${c.name}.quarantine: blood ${String(got.quarantine)} fixture ${String(c.expected_quarantine)}`,
        );
      }
      if (got.newExpiresAtMs !== c.expected_new_expires_at_ms) {
        diffs.push(
          `${c.name}.newExpiresAtMs: blood ${got.newExpiresAtMs} fixture ${c.expected_new_expires_at_ms}`,
        );
      }
      return diffs;
    });
  },
};

export { devBlocklist };
