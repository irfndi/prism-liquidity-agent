// Parity family: win-aware re-entry cooldown (P0-2).
//
// The TS oracle helpers are imported from the live cooldown module; fixtures
// come from `scripts/blood/gen-cooldown-win-fixtures.ts`. Extracted from
// parity.ts to keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { isWinReentryEligible, resolveReentryCooldownMs } from "../../engine/cooldown.js";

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

interface CooldownWinExpectation {
  readonly eligible: boolean;
  readonly ms: number;
}

function cooldownWinExpect(c: CooldownWinCase): CooldownWinExpectation {
  const eligible = isWinReentryEligible(
    c.exit_reason,
    c.realized_pnl_usd,
    c.win_reentry_min_net_usd,
  );
  return {
    eligible,
    ms: resolveReentryCooldownMs({
      exitReason: c.exit_reason,
      realizedPnlUsd: c.realized_pnl_usd,
      winReentryCooldownMs: c.win_reentry_cooldown_ms,
      winReentryMinNetUsd: c.win_reentry_min_net_usd,
      minReentryCooldownMs: c.min_reentry_cooldown_ms,
    }),
  };
}

const cooldownWin = {
  id: "cooldown-win",
  fixture: "fixtures/cooldown-win-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(cooldownWinCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`cooldown-win fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = cooldownWinExpect(c);
      if (want.eligible !== c.win_eligible) {
        stale.push(
          `${c.name}.win_eligible: TS now ${String(want.eligible)}, fixture ${String(c.win_eligible)}`,
        );
      }
      if (want.ms !== c.expectedWinReentryMs) {
        stale.push(
          `${c.name}.expectedWinReentryMs: TS now ${want.ms}, fixture ${c.expectedWinReentryMs}`,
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
      const want = cooldownWinExpect(c);
      return got.winReentryMs === want.ms
        ? []
        : [`${c.name}.winReentryMs: blood ${got.winReentryMs} ts ${want.ms}`];
    });
  },
};

export { cooldownWin };
