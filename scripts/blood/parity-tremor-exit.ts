// Parity family: repeated-tremor bounce-exit kernels (W14).
//
// The TypeScript `evaluateTremorStep` oracle was retired in Phase 4 batch 7;
// the shipped fixture expected values are the frozen oracle and the shared
// projection in `scripts/blood/tremor-exit-projection.ts` only checks the
// normalized integer config the Blood kernel consumes.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  DISABLED_TREMOR_CONFIG,
  TREMOR_WINDOW_MS,
  normalizeTremorConfig,
  tremorExpectation,
} from "./tremor-exit-projection.js";

const nonNegInt = z.number().int().nonnegative();
const signedInt = z.number().int();

const tremorCase = z.object({
  name: z.string(),
  valid: z.boolean(),
  invalid_input: z.enum(["none", "pnl", "now"]),
  min_drops_raw: z.number().nullable(),
  drop_pct: z.number().nullable(),
  bounce_pct: z.number().nullable(),
  min_drops: nonNegInt,
  pnl_bps: signedInt,
  now_ms: signedInt,
  window_ms: nonNegInt,
  drop_bps: signedInt,
  severe_drop_bps: signedInt,
  rearm_bps: signedInt,
  bounce_exit_bps: signedInt,
  rebreak_bps: signedInt,
  prior_timestamps_ms: z.array(signedInt),
  prior_in_dip: z.boolean(),
  prior_severe_known: z.boolean(),
  prior_severe_hit_at_ms: signedInt,
  prior_has_recovered_since_arm: z.boolean(),
  expected_exit: z.boolean(),
  expected_reason: z.number().int().min(0).max(2),
  expected_tremor_count: nonNegInt,
  expected_armed: z.boolean(),
  expected_next_timestamps_ms: z.array(signedInt),
  expected_next_in_dip: z.boolean(),
  expected_next_severe_known: z.boolean(),
  expected_next_severe_hit_at_ms: signedInt,
  expected_next_has_recovered_since_arm: z.boolean(),
});

const tremorFixture = z.object({
  cases: z.array(tremorCase).min(1),
});

const tremorRow = z.object({
  name: z.string(),
  exit: z.boolean(),
  reason: z.number().int().min(0).max(2),
  tremor_count: nonNegInt,
  armed: z.boolean(),
  next_timestamps_ms: z.array(signedInt),
  next_in_dip: z.boolean(),
  next_severe_hit_at_ms: signedInt.nullable(),
  next_has_recovered_since_arm: z.boolean(),
});

type TremorCase = z.infer<typeof tremorCase>;
type TremorFixture = z.infer<typeof tremorFixture>;
type TremorRow = z.infer<typeof tremorRow>;

function sameList(a: ReadonlyArray<number>, b: ReadonlyArray<number>): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function checkFixtureText(f: TremorFixture): Diff[] {
  const stale: Diff[] = [];
  for (const c of f.cases) {
    const normalized = normalizeTremorConfig({
      minDrops: c.min_drops_raw,
      dropPct: c.drop_pct,
      bouncePct: c.bounce_pct,
    });
    const config = normalized ?? DISABLED_TREMOR_CONFIG;
    const checks: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["valid", normalized !== null && c.invalid_input === "none", c.valid],
      ["window_ms", TREMOR_WINDOW_MS, c.window_ms],
      ["min_drops", config.min_drops, c.min_drops],
      ["drop_bps", config.drop_bps, c.drop_bps],
      ["severe_drop_bps", config.severe_drop_bps, c.severe_drop_bps],
      ["rearm_bps", config.rearm_bps, c.rearm_bps],
      ["bounce_exit_bps", config.bounce_exit_bps, c.bounce_exit_bps],
      ["rebreak_bps", config.rebreak_bps, c.rebreak_bps],
    ];
    for (const [field, now, stored] of checks) {
      if (now !== stored) {
        stale.push(`${c.name}.${field}: projection now ${String(now)}, fixture ${String(stored)}`);
      }
    }
  }
  return stale;
}

function compareRows(f: TremorFixture, rows: ReadonlyArray<TremorRow>): Diff[] {
  if (rows.length !== f.cases.length) {
    return [`row count blood=${rows.length} fixture=${f.cases.length}`];
  }
  const diffs: Diff[] = [];
  for (let i = 0; i < f.cases.length; i += 1) {
    const c: TremorCase = f.cases[i]!;
    const got = rows[i];
    if (got === undefined || got.name !== c.name) {
      diffs.push(`${c.name}: row ${i} is ${got?.name}`);
      continue;
    }
    const want = tremorExpectation(c);
    const expectedSevere = want.nextSevereKnown ? want.nextSevereHitAtMs : null;
    const checks: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["exit", got.exit, want.exit],
      ["reason", got.reason, want.reason],
      ["tremor_count", got.tremor_count, want.tremorCount],
      ["armed", got.armed, want.armed],
      ["next_in_dip", got.next_in_dip, want.nextInDip],
      ["next_severe_hit_at_ms", got.next_severe_hit_at_ms, expectedSevere],
      [
        "next_has_recovered_since_arm",
        got.next_has_recovered_since_arm,
        want.nextHasRecoveredSinceArm,
      ],
    ];
    for (const [field, blood, ts] of checks) {
      if (blood !== ts) {
        diffs.push(`${c.name}.${field}: blood ${String(blood)} expected ${String(ts)}`);
      }
    }
    if (!sameList(got.next_timestamps_ms, want.nextTimestampsMs)) {
      diffs.push(
        `${c.name}.next_timestamps_ms: blood [${got.next_timestamps_ms.join(",")}] expected [${want.nextTimestampsMs.join(",")}]`,
      );
    }
  }
  return diffs;
}

const tremorExit = {
  id: "tremor-exit",
  fixture: "fixtures/tremor-exit-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = tremorFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`tremor-exit fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = tremorFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`tremor-exit fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(tremorRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`tremor-exit blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { tremorExit };
