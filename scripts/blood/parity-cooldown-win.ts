// Parity family: win-aware re-entry cooldown (P0-2).
//
// The TS decision mirror (`resolveReentryCooldownMs`) was retired in phase 4
// batch 6; the committed fixture `expectedWinReentryMs` is the frozen contract.
// `isWinReentryEligible` stays as the float-PnL host projection the kernel
// takes and is checked against the fixture's `win_eligible` flag. Extracted
// from parity.ts to keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { isWinReentryEligible } from "../../engine/cooldown.js";

const cooldownWinCase = z.object({
  name: z.string(),
  exit_reason: z.string().nullable(),
  realized_pnl_usd: z.number().nullable(),
  win_reentry_cooldown_ms: z.number().int().nonnegative(),
  win_reentry_min_net_usd: z.number(),
  min_reentry_cooldown_ms: z.number().int().nonnegative(),
  win_eligible: z.boolean(),
  expectedWinReentryMs: z.number().int().nonnegative(),
});

const cooldownWinRow = z.object({
  name: z.string(),
  winReentryMs: z.number().int().nonnegative(),
});

type CooldownWinCase = z.infer<typeof cooldownWinCase>;
type CooldownWinRow = z.infer<typeof cooldownWinRow>;

function cooldownWinEligible(c: CooldownWinCase): boolean {
  return isWinReentryEligible(c.exit_reason, c.realized_pnl_usd, c.win_reentry_min_net_usd);
}

const cooldownWin = {
  id: "cooldown-win",
  fixture: "fixtures/cooldown-win-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(cooldownWinCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`cooldown-win fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const eligible = cooldownWinEligible(c);
      if (eligible !== c.win_eligible) {
        stale.push(
          `${c.name}.win_eligible: projection now ${String(eligible)}, fixture ${String(c.win_eligible)}`,
        );
      }
      const bound = eligible
        ? Math.min(c.win_reentry_cooldown_ms, c.min_reentry_cooldown_ms)
        : c.min_reentry_cooldown_ms;
      if (c.expectedWinReentryMs !== bound) {
        stale.push(
          `${c.name}.expectedWinReentryMs: fixture ${c.expectedWinReentryMs} outside kernel rule ${bound}`,
        );
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(cooldownWinCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(cooldownWinRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`cooldown-win blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: CooldownWinRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      return got.winReentryMs === c.expectedWinReentryMs
        ? []
        : [`${c.name}.winReentryMs: blood ${got.winReentryMs} fixture ${c.expectedWinReentryMs}`];
    });
  },
};

export { cooldownWin };
