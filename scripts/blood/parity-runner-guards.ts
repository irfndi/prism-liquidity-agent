// Parity family: runner-lane guard integer kernels (W8).
//
// The runner-guard family is Blood primary since Phase 4 batch 3; the
// committed fixture expected values are the frozen oracle, re-validated
// through the frozen fixture-authoring copies in
// `scripts/blood/oracle-runner-guards.ts`. Fixtures come from
// `scripts/blood/gen-runner-guard-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  frozenIsKnownFallingKnife,
  frozenIsNetBleedInRange,
  frozenScaleInBandLeg,
  frozenScaleInTopUpLegUsd,
} from "./oracle-runner-guards.js";

// ─── Family: runner guards ───────────────────────────────────────────────────

const runnerProvenanceCase = z.object({
  name: z.string(),
  mode_enabled: z.boolean(),
  is_launch: z.boolean(),
  in_launch_scan: z.boolean(),
  runner: z.boolean(),
  expected_provenance: z.boolean(),
});

const scaleInBandCase = z.object({
  name: z.string(),
  lower_bin: z.number().int(),
  upper_bin: z.number().int(),
  active_bin: z.number().int(),
  expected_side: z.number().int().min(0).max(2),
});

const scaleInTopupCase = z.object({
  name: z.string(),
  side: z.number().int().min(0).max(2),
  top_cents: z.number().int().nonnegative(),
  expected_x_cents: z.number().int().nonnegative(),
  expected_y_cents: z.number().int().nonnegative(),
});

const netBleedRangeCase = z.object({
  name: z.string(),
  active_bin: z.number().int(),
  lower_bin: z.number().int(),
  upper_bin: z.number().int(),
  expected_in_range: z.boolean(),
});

const fallingKnifeCase = z.object({
  name: z.string(),
  drift_known: z.boolean(),
  has_non_major: z.boolean(),
  change_known: z.boolean(),
  change_neg: z.boolean(),
  change_mag: z.number().int().nonnegative(),
  floor_mag: z.number().int().nonnegative(),
  expected_blocks: z.boolean(),
});

const runnerGuardFixture = z.object({
  runner_provenance: z.array(runnerProvenanceCase).min(1),
  scale_in_band: z.array(scaleInBandCase).min(1),
  scale_in_topup: z.array(scaleInTopupCase).min(1),
  net_bleed_range: z.array(netBleedRangeCase).min(1),
  falling_knife: z.array(fallingKnifeCase).min(1),
});

const runnerProvenanceRow = z.object({
  family: z.literal("runner_provenance"),
  name: z.string(),
  provenance: z.boolean(),
});
const scaleInBandRow = z.object({
  family: z.literal("scale_in_band"),
  name: z.string(),
  side: z.number().int().min(0).max(2),
});
const scaleInTopupRow = z.object({
  family: z.literal("scale_in_topup"),
  name: z.string(),
  x_cents: z.number().int().nonnegative(),
  y_cents: z.number().int().nonnegative(),
});
const netBleedRangeRow = z.object({
  family: z.literal("net_bleed_range"),
  name: z.string(),
  in_range: z.boolean(),
});
const fallingKnifeRow = z.object({
  family: z.literal("falling_knife"),
  name: z.string(),
  blocks: z.boolean(),
});

const runnerGuardRow = z.discriminatedUnion("family", [
  runnerProvenanceRow,
  scaleInBandRow,
  scaleInTopupRow,
  netBleedRangeRow,
  fallingKnifeRow,
]);

type RunnerGuardFixture = z.infer<typeof runnerGuardFixture>;
type RunnerProvenanceCase = z.infer<typeof runnerProvenanceCase>;
type ScaleInBandCase = z.infer<typeof scaleInBandCase>;
type ScaleInTopupCase = z.infer<typeof scaleInTopupCase>;
type NetBleedRangeCase = z.infer<typeof netBleedRangeCase>;
type FallingKnifeCase = z.infer<typeof fallingKnifeCase>;
type RunnerGuardRow = z.infer<typeof runnerGuardRow>;

const LEG_CODES: Readonly<Record<"y" | "x" | "both", number>> = {
  y: 0,
  x: 1,
  both: 2,
};

function provenanceExpect(c: RunnerProvenanceCase): boolean {
  return c.mode_enabled && c.is_launch && (c.in_launch_scan || c.runner);
}

function bandExpect(c: ScaleInBandCase): number {
  const leg = frozenScaleInBandLeg({
    activeBinId: c.active_bin,
    newLowerBinId: c.lower_bin,
    newUpperBinId: c.upper_bin,
  });
  return LEG_CODES[leg];
}

function topupExpect(c: ScaleInTopupCase) {
  const leg = c.side === 0 ? "y" : c.side === 1 ? "x" : "both";
  const ts = frozenScaleInTopUpLegUsd(leg, c.top_cents / 100);
  return { x: Math.round(ts.xUsd * 100), y: Math.round(ts.yUsd * 100) };
}

function rangeExpect(c: NetBleedRangeCase): boolean {
  return frozenIsNetBleedInRange(c.active_bin, c.lower_bin, c.upper_bin);
}

function knifeExpect(c: FallingKnifeCase): boolean {
  const changePct = c.change_known
    ? c.change_neg
      ? -c.change_mag / 10_000
      : c.change_mag / 10_000
    : null;
  return frozenIsKnownFallingKnife({
    driftKnown: c.drift_known,
    changePct,
    hasNonMajorLeg: c.has_non_major,
    dropFloorPct: c.floor_mag / 10_000,
  });
}

function expectedRowCount(f: RunnerGuardFixture): number {
  return (
    f.runner_provenance.length +
    f.scale_in_band.length +
    f.scale_in_topup.length +
    f.net_bleed_range.length +
    f.falling_knife.length
  );
}

function pushBoolField(stale: Diff[], label: string, want: boolean, stored: boolean): void {
  if (want !== stored) {
    stale.push(`${label}: TS now ${String(want)}, fixture ${String(stored)}`);
  }
}

function pushNumberField(stale: Diff[], label: string, want: number, stored: number): void {
  if (want !== stored) stale.push(`${label}: TS now ${want}, fixture ${stored}`);
}

function checkRunnerProvenance(cases: ReadonlyArray<RunnerProvenanceCase>, stale: Diff[]): void {
  for (const c of cases) {
    pushBoolField(
      stale,
      `${c.name}.expected_provenance`,
      provenanceExpect(c),
      c.expected_provenance,
    );
  }
}

function checkScaleInBand(cases: ReadonlyArray<ScaleInBandCase>, stale: Diff[]): void {
  for (const c of cases) {
    pushNumberField(stale, `${c.name}.expected_side`, bandExpect(c), c.expected_side);
  }
}

function checkScaleInTopup(cases: ReadonlyArray<ScaleInTopupCase>, stale: Diff[]): void {
  for (const c of cases) {
    if (c.top_cents % 2 !== 0) {
      stale.push(`${c.name}.top_cents: odd-cent top ${c.top_cents} is outside the exact-cent grid`);
      continue;
    }
    const want = topupExpect(c);
    pushNumberField(stale, `${c.name}.expected_x_cents`, want.x, c.expected_x_cents);
    pushNumberField(stale, `${c.name}.expected_y_cents`, want.y, c.expected_y_cents);
  }
}

function checkNetBleedRange(cases: ReadonlyArray<NetBleedRangeCase>, stale: Diff[]): void {
  for (const c of cases) {
    pushBoolField(stale, `${c.name}.expected_in_range`, rangeExpect(c), c.expected_in_range);
  }
}

function checkFallingKnife(cases: ReadonlyArray<FallingKnifeCase>, stale: Diff[]): void {
  for (const c of cases) {
    pushBoolField(stale, `${c.name}.expected_blocks`, knifeExpect(c), c.expected_blocks);
  }
}

function checkFixtureText(f: RunnerGuardFixture): Diff[] {
  const stale: Diff[] = [];
  checkRunnerProvenance(f.runner_provenance, stale);
  checkScaleInBand(f.scale_in_band, stale);
  checkScaleInTopup(f.scale_in_topup, stale);
  checkNetBleedRange(f.net_bleed_range, stale);
  checkFallingKnife(f.falling_knife, stale);
  return stale;
}

function rowMismatchLabel(name: string, got: RunnerGuardRow | undefined, index: number): Diff {
  if (got === undefined) return `${name}: row ${index} missing`;
  return `${name}: row ${index} is ${got.family}:${got.name}`;
}

function compareRunnerProvenance(
  cases: ReadonlyArray<RunnerProvenanceCase>,
  rows: ReadonlyArray<RunnerGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "runner_provenance" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    if (got.provenance !== c.expected_provenance) {
      diffs.push(
        `${c.name}.provenance: blood ${String(got.provenance)} expected ${String(c.expected_provenance)}`,
      );
    }
  }
  return index;
}

function compareScaleInBand(
  cases: ReadonlyArray<ScaleInBandCase>,
  rows: ReadonlyArray<RunnerGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "scale_in_band" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    if (got.side !== c.expected_side) {
      diffs.push(`${c.name}.side: blood ${got.side} expected ${c.expected_side}`);
    }
  }
  return index;
}

function compareScaleInTopup(
  cases: ReadonlyArray<ScaleInTopupCase>,
  rows: ReadonlyArray<RunnerGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "scale_in_topup" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    if (got.x_cents !== c.expected_x_cents) {
      diffs.push(`${c.name}.x_cents: blood ${got.x_cents} expected ${c.expected_x_cents}`);
    }
    if (got.y_cents !== c.expected_y_cents) {
      diffs.push(`${c.name}.y_cents: blood ${got.y_cents} expected ${c.expected_y_cents}`);
    }
  }
  return index;
}

function compareNetBleedRange(
  cases: ReadonlyArray<NetBleedRangeCase>,
  rows: ReadonlyArray<RunnerGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "net_bleed_range" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    if (got.in_range !== c.expected_in_range) {
      diffs.push(
        `${c.name}.in_range: blood ${String(got.in_range)} expected ${String(c.expected_in_range)}`,
      );
    }
  }
  return index;
}

function compareFallingKnife(
  cases: ReadonlyArray<FallingKnifeCase>,
  rows: ReadonlyArray<RunnerGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "falling_knife" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    if (got.blocks !== c.expected_blocks) {
      diffs.push(
        `${c.name}.blocks: blood ${String(got.blocks)} expected ${String(c.expected_blocks)}`,
      );
    }
  }
  return index;
}

function compareFixtureText(f: RunnerGuardFixture, rows: ReadonlyArray<RunnerGuardRow>): Diff[] {
  const expectedCount = expectedRowCount(f);
  if (rows.length !== expectedCount) {
    return [`row count blood=${rows.length} fixture=${expectedCount}`];
  }
  const diffs: Diff[] = [];
  let index = 0;
  index = compareRunnerProvenance(f.runner_provenance, rows, index, diffs);
  index = compareScaleInBand(f.scale_in_band, rows, index, diffs);
  index = compareScaleInTopup(f.scale_in_topup, rows, index, diffs);
  index = compareNetBleedRange(f.net_bleed_range, rows, index, diffs);
  compareFallingKnife(f.falling_knife, rows, index, diffs);
  return diffs;
}

const runnerGuards = {
  id: "runner-guards",
  fixture: "fixtures/runner-guard-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = runnerGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`runner-guards fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = runnerGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`runner-guards fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(runnerGuardRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`runner-guards blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareFixtureText(parsed.data, rowsParsed.data);
  },
};

export { runnerGuards };
