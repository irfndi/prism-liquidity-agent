// Parity family: System One promotion gate kernels.
//
// Both promotion-gate kernels are Blood primary and their TypeScript twins
// were retired (Phase 4 batch 15); the committed fixture's expected values are
// the frozen oracle. Fixtures come from
// `scripts/blood/gen-systemone-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";

const floorCase = z.object({
  name: z.string(),
  min_samples: z.number().int().min(0),
  expected_floor: z.number().int().min(0),
});

const promotionCase = z.object({
  name: z.string(),
  total: z.number().int().min(0),
  high: z.number().int().min(0),
  low: z.number().int().min(0),
  min_samples: z.number().int().min(0),
  avg_lift: z.boolean(),
  high_avg_pos: z.boolean(),
  win_rate_nonneg: z.boolean(),
  pf_lift: z.boolean(),
  calibration: z.boolean(),
  brier_beats: z.boolean(),
  single_provider: z.boolean(),
  expected_ready: z.boolean(),
});

const systemOneFixture = z.object({
  floor: z.array(floorCase).min(1),
  promotion: z.array(promotionCase).min(1),
});

const systemOneRow = z.object({
  family: z.enum(["systemone_floor", "systemone_promotion"]),
  name: z.string(),
  verdict: z.union([z.boolean(), z.number().int().min(0)]),
});

type SystemOneFixture = z.infer<typeof systemOneFixture>;
type SystemOneRow = z.infer<typeof systemOneRow>;

function compareRows(f: SystemOneFixture, rows: ReadonlyArray<SystemOneRow>): Diff[] {
  const expected: SystemOneRow[] = [
    ...f.floor.map((c) => ({
      family: "systemone_floor" as const,
      name: c.name,
      verdict: c.expected_floor,
    })),
    ...f.promotion.map((c) => ({
      family: "systemone_promotion" as const,
      name: c.name,
      verdict: c.expected_ready,
    })),
  ];
  if (rows.length !== expected.length) {
    return [`row count blood=${rows.length} fixture=${expected.length}`];
  }
  const diffs: Diff[] = [];
  for (let index = 0; index < expected.length; index += 1) {
    const want = expected[index]!;
    const got = rows[index];
    if (got === undefined || got.family !== want.family || got.name !== want.name) {
      diffs.push(`${want.name}: row ${index} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (got.verdict !== want.verdict) {
      diffs.push(`${want.name}.verdict: blood ${String(got.verdict)} ts ${String(want.verdict)}`);
    }
  }
  return diffs;
}

const systemOne = {
  id: "systemone",
  fixture: "fixtures/systemone-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = systemOneFixture.safeParse(JSON.parse(text));
    return parsed.success ? [] : [`systemone fixture malformed: ${parsed.error.message}`];
  },
  compare(text: string, output: string): Diff[] {
    const parsed = systemOneFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`systemone fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(systemOneRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`systemone blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { systemOne };
