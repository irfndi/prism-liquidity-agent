// Parity family: entry-range-guard integer kernels — below-market margin
// contract (PR #761) plus P0-1 funded single-sided bounds and OOR side.
//
// The funded-bounds oracle is `resolveFundedBinBoundsClamped` — the clamped
// core the Blood family models. `resolveFundedBinBounds` adds the normal-entry
// width-preservation policy and is covered by `bench/funded-bounds-oor-side`.
//
// The TS oracle helpers are imported from the live guard module; fixtures come
// from `scripts/blood/gen-entry-band-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import { z } from "zod";
import {
  classifyOorSide,
  fitsBelowMarketBand,
  minDipOffsetBins,
  resolveEntryRangeSupport,
  resolveFundedBinBoundsClamped,
} from "../../engine/entry-range-guard.js";
import type { EntryDepositMode, EntrySingleSidedSide } from "../../engine/types.js";

type Diff = string;

const ACTIVE_BIN_ID = 5_000;

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const entryBandCase = z.object({
  name: z.string(),
  dip_offset: z.number(),
  half_width: z.number(),
  expected_min_dip_offset: z.number(),
  expected_fits: z.boolean(),
  expected_guard_accepts: z.boolean(),
  expected_clamped: z.number(),
});

const fundedBoundsCase = z.object({
  name: z.string(),
  mode: z.number().int().min(0).max(2),
  forced: z.boolean(),
  lower: z.number().int(),
  upper: z.number().int(),
  active: z.number().int(),
  expected_ok: z.boolean(),
  expected_lower: z.number().int().nullable(),
  expected_upper: z.number().int().nullable(),
});

const oorSideCase = z.object({
  name: z.string(),
  lower: z.number().int(),
  upper: z.number().int(),
  active: z.number().int(),
  expected_side: z.enum(["above", "below"]).nullable(),
});

const entryBandFixture = z.object({
  cases: z.array(entryBandCase).min(1),
  funded_bounds: z.array(fundedBoundsCase).min(1),
  oor_side: z.array(oorSideCase).min(1),
});

const bandRow = z.object({
  family: z.literal("band"),
  name: z.string(),
  min_dip_offset: z.number(),
  fits: z.boolean(),
  guard_accepts: z.boolean(),
  clamped: z.number(),
});

const fundedBoundsRow = z.object({
  family: z.literal("funded_bounds"),
  name: z.string(),
  ok: z.boolean(),
  lower: z.number().int().nullable(),
  upper: z.number().int().nullable(),
});

const oorSideRow = z.object({
  family: z.literal("oor_side"),
  name: z.string(),
  side: z.enum(["above", "below"]).nullable(),
});

const entryBandRow = z.discriminatedUnion("family", [bandRow, fundedBoundsRow, oorSideRow]);

type EntryBandCase = z.infer<typeof entryBandCase>;
type FundedBoundsCase = z.infer<typeof fundedBoundsCase>;
type OorSideCase = z.infer<typeof oorSideCase>;
type EntryBandFixture = z.infer<typeof entryBandFixture>;
type EntryBandRow = z.infer<typeof entryBandRow>;

// ─── TS oracle expectations ──────────────────────────────────────────────────

interface EntryBandExpectation {
  readonly minDipOffset: number;
  readonly fits: boolean;
  readonly guardAccepts: boolean;
  readonly clamped: number;
}

function entryBandExpect(c: EntryBandCase): EntryBandExpectation {
  const floor = minDipOffsetBins(c.half_width);
  const support = resolveEntryRangeSupport({
    activeBinId: ACTIVE_BIN_ID,
    lowerBinId: ACTIVE_BIN_ID + c.dip_offset - c.half_width,
    upperBinId: ACTIVE_BIN_ID + c.dip_offset + c.half_width,
    depositXAtomic: 0n,
    depositYAtomic: 1n,
    forcedSide: "y",
  });
  return {
    minDipOffset: floor,
    fits: fitsBelowMarketBand(c.dip_offset, c.half_width),
    guardAccepts: support.ok,
    clamped: Math.min(c.dip_offset, floor),
  };
}

interface FundedBoundsExpectation {
  readonly ok: boolean;
  readonly lower: number | null;
  readonly upper: number | null;
}

function fundedBoundsExpect(c: FundedBoundsCase): FundedBoundsExpectation {
  const depositMode: EntryDepositMode =
    c.mode === 1 ? "single-sided-y" : c.mode === 2 ? "single-sided-x" : "two-sided";
  const forcedSide: EntrySingleSidedSide | undefined = c.forced
    ? c.mode === 1
      ? "y"
      : c.mode === 2
        ? "x"
        : undefined
    : undefined;
  const bounds = resolveFundedBinBoundsClamped(c.lower, c.upper, c.active, depositMode, forcedSide);
  return {
    ok: bounds.ok,
    lower: bounds.ok ? bounds.lowerBinId : null,
    upper: bounds.ok ? bounds.upperBinId : null,
  };
}

function oorSideExpect(c: OorSideCase): "above" | "below" | null {
  return classifyOorSide(c.lower, c.upper, c.active);
}

// ─── Fixture staleness checks ────────────────────────────────────────────────

function checkEntryBand(c: EntryBandCase, stale: Diff[]): void {
  const want = entryBandExpect(c);
  if (want.minDipOffset !== c.expected_min_dip_offset) {
    stale.push(
      `${c.name}.minDipOffset: TS now ${want.minDipOffset}, fixture ${c.expected_min_dip_offset}`,
    );
  }
  if (want.fits !== c.expected_fits) {
    stale.push(`${c.name}.fits: TS now ${String(want.fits)}, fixture ${String(c.expected_fits)}`);
  }
  if (want.guardAccepts !== c.expected_guard_accepts) {
    stale.push(
      `${c.name}.guardAccepts: TS now ${String(want.guardAccepts)}, fixture ${String(c.expected_guard_accepts)}`,
    );
  }
  if (want.clamped !== c.expected_clamped) {
    stale.push(`${c.name}.clamped: TS now ${want.clamped}, fixture ${c.expected_clamped}`);
  }
}

function checkFundedBounds(c: FundedBoundsCase, stale: Diff[]): void {
  const want = fundedBoundsExpect(c);
  if (want.ok !== c.expected_ok) {
    stale.push(`${c.name}.ok: TS now ${String(want.ok)}, fixture ${String(c.expected_ok)}`);
  }
  if (want.lower !== c.expected_lower) {
    stale.push(
      `${c.name}.lower: TS now ${String(want.lower)}, fixture ${String(c.expected_lower)}`,
    );
  }
  if (want.upper !== c.expected_upper) {
    stale.push(
      `${c.name}.upper: TS now ${String(want.upper)}, fixture ${String(c.expected_upper)}`,
    );
  }
}

function checkOorSide(c: OorSideCase, stale: Diff[]): void {
  const want = oorSideExpect(c);
  if (want !== c.expected_side) {
    stale.push(`${c.name}.side: TS now ${String(want)}, fixture ${String(c.expected_side)}`);
  }
}

function checkFixtureText(f: EntryBandFixture): Diff[] {
  const stale: Diff[] = [];
  for (const c of f.cases) checkEntryBand(c, stale);
  for (const c of f.funded_bounds) checkFundedBounds(c, stale);
  for (const c of f.oor_side) checkOorSide(c, stale);
  return stale;
}

// ─── Blood output comparison ─────────────────────────────────────────────────

function rowMismatch(name: string, got: EntryBandRow | undefined, index: number): Diff {
  if (got === undefined) return `${name}: row ${index} missing`;
  return `${name}: row ${index} is ${got.family}:${got.name}`;
}

function compareBand(
  cases: ReadonlyArray<EntryBandCase>,
  rows: ReadonlyArray<EntryBandRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "band" || got.name !== c.name) {
      diffs.push(rowMismatch(c.name, got, current));
      continue;
    }
    const want = entryBandExpect(c);
    if (got.min_dip_offset !== want.minDipOffset)
      diffs.push(`${c.name}.min_dip_offset: blood ${got.min_dip_offset} ts ${want.minDipOffset}`);
    if (got.fits !== want.fits)
      diffs.push(`${c.name}.fits: blood ${String(got.fits)} ts ${String(want.fits)}`);
    if (got.guard_accepts !== want.guardAccepts)
      diffs.push(
        `${c.name}.guard_accepts: blood ${String(got.guard_accepts)} ts ${String(want.guardAccepts)}`,
      );
    if (got.clamped !== want.clamped)
      diffs.push(`${c.name}.clamped: blood ${got.clamped} ts ${want.clamped}`);
  }
  return index;
}

function compareFundedBounds(
  cases: ReadonlyArray<FundedBoundsCase>,
  rows: ReadonlyArray<EntryBandRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "funded_bounds" || got.name !== c.name) {
      diffs.push(rowMismatch(c.name, got, current));
      continue;
    }
    const want = fundedBoundsExpect(c);
    if (got.ok !== want.ok)
      diffs.push(`${c.name}.ok: blood ${String(got.ok)} ts ${String(want.ok)}`);
    if (got.lower !== want.lower)
      diffs.push(`${c.name}.lower: blood ${String(got.lower)} ts ${String(want.lower)}`);
    if (got.upper !== want.upper)
      diffs.push(`${c.name}.upper: blood ${String(got.upper)} ts ${String(want.upper)}`);
  }
  return index;
}

function compareOorSide(
  cases: ReadonlyArray<OorSideCase>,
  rows: ReadonlyArray<EntryBandRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "oor_side" || got.name !== c.name) {
      diffs.push(rowMismatch(c.name, got, current));
      continue;
    }
    const want = oorSideExpect(c);
    if (got.side !== want)
      diffs.push(`${c.name}.side: blood ${String(got.side)} ts ${String(want)}`);
  }
  return index;
}

function compareFixtureText(f: EntryBandFixture, rows: ReadonlyArray<EntryBandRow>): Diff[] {
  const expectedCount = f.cases.length + f.funded_bounds.length + f.oor_side.length;
  if (rows.length !== expectedCount) {
    return [`row count blood=${rows.length} fixture=${expectedCount}`];
  }
  const diffs: Diff[] = [];
  let index = 0;
  index = compareBand(f.cases, rows, index, diffs);
  index = compareFundedBounds(f.funded_bounds, rows, index, diffs);
  compareOorSide(f.oor_side, rows, index, diffs);
  return diffs;
}

const entryBand = {
  id: "entry-band",
  fixture: "fixtures/entry-band-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = entryBandFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`entry-band fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = entryBandFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`entry-band fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(entryBandRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`entry-band blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareFixtureText(parsed.data, rowsParsed.data);
  },
};

export { entryBand };
