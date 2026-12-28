// Parity family: falling-knife hysteresis kernels (W13).
//
// The falling-knife family is Blood primary since Phase 4 batch 19; the
// committed fixture expected values are the frozen oracle, re-validated
// through `scripts/blood/oracle-falling-knife.ts`. Fixtures come from
// `scripts/blood/gen-falling-knife-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { frozenEvaluateFallingKnifeHysteresis } from "./oracle-falling-knife.js";

const nonNegInt = z.number().int().nonnegative();
const signedInt = z.number().int();

const fallingKnifeCase = z.object({
  name: z.string(),
  has_non_major: z.boolean(),
  drift_known: z.boolean(),
  change_known: z.boolean(),
  change_bps: signedInt,
  drop_floor_bps: nonNegInt,
  hysteresis_bps: nonNegInt,
  has_last_trip: z.boolean(),
  last_trip_at_ms: nonNegInt,
  now_ms: nonNegInt,
  cooldown_ms: nonNegInt,
  expected_blocked: z.boolean(),
  expected_mode: z.number().int().min(0).max(2),
  expected_tripped_at_ms: nonNegInt.nullable(),
  expected_recovered: z.boolean(),
});

const fallingKnifeFixture = z.object({
  cases: z.array(fallingKnifeCase).min(1),
});

const fallingKnifeRow = z.object({
  name: z.string(),
  blocked: z.boolean(),
  mode: z.number().int().min(0).max(2),
  tripped_at_ms: nonNegInt.nullable(),
  recovered: z.boolean(),
});

type FallingKnifeCase = z.infer<typeof fallingKnifeCase>;
type FallingKnifeFixture = z.infer<typeof fallingKnifeFixture>;
type FallingKnifeRow = z.infer<typeof fallingKnifeRow>;

const MODE_CODES = { none: 0, fresh: 1, active: 2 } as const;

interface FallingKnifeExpectation {
  readonly blocked: boolean;
  readonly mode: number;
  readonly trippedAtMs: number | null;
  readonly recovered: boolean;
}

function fallingKnifeExpect(c: FallingKnifeCase): FallingKnifeExpectation {
  const verdict = frozenEvaluateFallingKnifeHysteresis({
    driftKnown: c.drift_known,
    changePct: c.change_known ? c.change_bps / 10_000 : null,
    hasNonMajorLeg: c.has_non_major,
    dropFloorPct: c.drop_floor_bps / 10_000,
    hysteresisPct: c.hysteresis_bps / 10_000,
    cooldownMs: c.cooldown_ms,
    nowMs: c.now_ms,
    lastTripAtMs: c.has_last_trip ? c.last_trip_at_ms : undefined,
  });
  return {
    blocked: verdict.blocked,
    mode: MODE_CODES[verdict.mode],
    trippedAtMs: verdict.trippedAtMs,
    recovered: verdict.recovered,
  };
}

function checkFixtureText(f: FallingKnifeFixture): Diff[] {
  const stale: Diff[] = [];
  for (const c of f.cases) {
    const want = fallingKnifeExpect(c);
    const fields: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["expected_blocked", want.blocked, c.expected_blocked],
      ["expected_mode", want.mode, c.expected_mode],
      ["expected_tripped_at_ms", want.trippedAtMs, c.expected_tripped_at_ms],
      ["expected_recovered", want.recovered, c.expected_recovered],
    ];
    for (const [field, now, stored] of fields) {
      if (now !== stored) {
        stale.push(`${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`);
      }
    }
  }
  return stale;
}

function compareRows(f: FallingKnifeFixture, rows: ReadonlyArray<FallingKnifeRow>): Diff[] {
  if (rows.length !== f.cases.length) {
    return [`row count blood=${rows.length} fixture=${f.cases.length}`];
  }
  const diffs: Diff[] = [];
  for (let i = 0; i < f.cases.length; i += 1) {
    const c = f.cases[i]!;
    const got = rows[i];
    if (got === undefined || got.name !== c.name) {
      diffs.push(`${c.name}: row ${i} is ${got?.name}`);
      continue;
    }
    const want = fallingKnifeExpect(c);
    const fields: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["blocked", got.blocked, want.blocked],
      ["mode", got.mode, want.mode],
      ["tripped_at_ms", got.tripped_at_ms, want.trippedAtMs],
      ["recovered", got.recovered, want.recovered],
    ];
    for (const [field, blood, ts] of fields) {
      if (blood !== ts) {
        diffs.push(`${c.name}.${field}: blood ${String(blood)} ts ${String(ts)}`);
      }
    }
  }
  return diffs;
}

const fallingKnife = {
  id: "falling-knife",
  fixture: "fixtures/falling-knife-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = fallingKnifeFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`falling-knife fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = fallingKnifeFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`falling-knife fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(fallingKnifeRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`falling-knife blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { fallingKnife };
