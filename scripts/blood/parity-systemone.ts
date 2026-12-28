// Parity family: System One promotion gate kernels.
//
// TS oracles are `systemOneCohortFloor` and `systemOnePromotionReady` in
// `engine/systemone-promotion.ts`; fixtures come from
// `scripts/blood/gen-systemone-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { systemOneCohortFloor, systemOnePromotionReady } from "../../engine/systemone-promotion.js";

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

type FloorCase = z.infer<typeof floorCase>;
type PromotionCase = z.infer<typeof promotionCase>;
type SystemOneFixture = z.infer<typeof systemOneFixture>;
type SystemOneRow = z.infer<typeof systemOneRow>;

function checkFloorRow(c: FloorCase): Diff[] {
  const want = systemOneCohortFloor(c.min_samples);
  return want === c.expected_floor
    ? []
    : [`${c.name}.expected_floor: TS now ${want}, fixture ${c.expected_floor}`];
}

function checkPromotionRow(c: PromotionCase): Diff[] {
  const want = systemOnePromotionReady({
    total: c.total,
    high: c.high,
    low: c.low,
    minSamples: c.min_samples,
    avgPnlLift: c.avg_lift,
    positiveHighAvgPnl: c.high_avg_pos,
    winRateNonNegative: c.win_rate_nonneg,
    profitFactorLift: c.pf_lift,
    calibrationAvailable: c.calibration,
    brierBeatsBaseRate: c.brier_beats,
    singleProviderModel: c.single_provider,
  });
  return want === c.expected_ready
    ? []
    : [`${c.name}.expected_ready: TS now ${want}, fixture ${c.expected_ready}`];
}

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
    if (!parsed.success) return [`systemone fixture malformed: ${parsed.error.message}`];
    return [
      ...parsed.data.floor.flatMap(checkFloorRow),
      ...parsed.data.promotion.flatMap(checkPromotionRow),
    ];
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
