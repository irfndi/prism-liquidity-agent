// Generates the Blood parity fixture table for the entry-range-guard integer
// kernels (`native/blood/entry_band_kernels.blood`).
//
// Oracles: `engine/entry-range-guard.ts` (`minDipOffsetBins`,
// `fitsBelowMarketBand`, the forced-Y `resolveEntryRangeSupport` verdict at
// active bin 5000 with `depositXAtomic=0n`, `depositYAtomic=1n`,
// `forcedSide: "y"`), the shared planner clamp
// `Math.min(raw, minDipOffsetBins(halfWidth))`, `resolveFundedBinBoundsClamped`
// (the clamped core the Blood family models; the width-preserving entry
// wrapper is TS-side policy) and `classifyOorSide`. Expected values are the TS
// oracle's verdicts, so the fixture cannot drift from it.
//
// Regenerate with: bun run scripts/blood/gen-entry-band-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyOorSide,
  fitsBelowMarketBand,
  minDipOffsetBins,
  resolveEntryRangeSupport,
  resolveFundedBinBoundsClamped,
} from "../../engine/entry-range-guard.js";
import type { EntryDepositMode, EntrySingleSidedSide } from "../../engine/types.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/entry-band-cases.json",
);

const ACTIVE_BIN_ID = 5_000;
const DEPOSIT_X_ATOMIC = 0n;
const DEPOSIT_Y_ATOMIC = 1n;

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Row {
  readonly name: string;
  readonly dip_offset: number;
  readonly half_width: number;
  readonly expected_min_dip_offset: number;
  readonly expected_fits: boolean;
  readonly expected_guard_accepts: boolean;
  readonly expected_clamped: number;
}

interface FundedBoundsRow {
  readonly name: string;
  readonly mode: number;
  readonly forced: boolean;
  readonly lower: number;
  readonly upper: number;
  readonly active: number;
  readonly expected_ok: boolean;
  readonly expected_lower: number | null;
  readonly expected_upper: number | null;
}

interface OorSideRow {
  readonly name: string;
  readonly lower: number;
  readonly upper: number;
  readonly active: number;
  readonly expected_side: "above" | "below" | null;
}

function addRow(rows: Row[], name: string, dipOffset: number, halfWidth: number): void {
  const floor = minDipOffsetBins(halfWidth);
  const support = resolveEntryRangeSupport({
    activeBinId: ACTIVE_BIN_ID,
    lowerBinId: ACTIVE_BIN_ID + dipOffset - halfWidth,
    upperBinId: ACTIVE_BIN_ID + dipOffset + halfWidth,
    depositXAtomic: DEPOSIT_X_ATOMIC,
    depositYAtomic: DEPOSIT_Y_ATOMIC,
    forcedSide: "y",
  });
  const fits = fitsBelowMarketBand(dipOffset, halfWidth);
  if (support.ok !== fits) {
    throw new Error(
      `entry-band oracle disagreement for ${name}: fits=${String(fits)} guard=${String(support.ok)}`,
    );
  }
  rows.push({
    name,
    dip_offset: dipOffset,
    half_width: halfWidth,
    expected_min_dip_offset: floor,
    expected_fits: fits,
    expected_guard_accepts: support.ok,
    expected_clamped: Math.min(dipOffset, floor),
  });
}

/** Lean boundary vectors from `Laws.lean` (flush band, one bin deeper, floors). */
function leanVectorRows(rows: Row[]): void {
  addRow(rows, "lean-flush-band-rejected", -3, 2);
  addRow(rows, "lean-one-bin-deeper-accepted", -4, 2);
  addRow(rows, "lean-floor-two-bin-band", minDipOffsetBins(2), 2);
  addRow(rows, "lean-floor-zero-width", minDipOffsetBins(0), 0);
  addRow(rows, "lean-unmargined-floor-rejected", minDipOffsetBins(2) + 1, 2);
  addRow(rows, "lean-unmargined-zero-width-rejected", minDipOffsetBins(0) + 1, 0);
}

/** Boundary sweep: half widths 0..120, offsets floor-4 .. floor+4. */
function boundaryRows(rows: Row[]): void {
  for (let halfWidth = 0; halfWidth <= 120; halfWidth += 1) {
    const floor = minDipOffsetBins(halfWidth);
    for (let offset = floor - 4; offset <= floor + 4; offset += 1) {
      addRow(rows, `boundary-hw${halfWidth}-off${offset}`, offset, halfWidth);
    }
  }
}

/** Seeded random grid across half widths 0..120 and offsets around the floor. */
function seededRows(rows: Row[]): void {
  const rand = seeded(0xeb);
  for (let i = 0; i < 180; i += 1) {
    const halfWidth = Math.floor(rand() * 121);
    const floor = minDipOffsetBins(halfWidth);
    const offset = floor + Math.floor(rand() * 13) - 6;
    addRow(rows, `seeded-${i}`, offset, halfWidth);
  }
}

// ─── funded single-sided bounds (P0-1) ───────────────────────────────────────

function addFunded(
  rows: FundedBoundsRow[],
  name: string,
  lower: number,
  upper: number,
  active: number,
  mode: number,
  forced: boolean,
): void {
  const depositMode: EntryDepositMode =
    mode === 1 ? "single-sided-y" : mode === 2 ? "single-sided-x" : "two-sided";
  const forcedSide: EntrySingleSidedSide | undefined = forced
    ? mode === 1
      ? "y"
      : mode === 2
        ? "x"
        : undefined
    : undefined;
  const result = resolveFundedBinBoundsClamped(lower, upper, active, depositMode, forcedSide);
  rows.push({
    name,
    mode,
    forced,
    lower,
    upper,
    active,
    expected_ok: result.ok,
    expected_lower: result.ok ? result.lowerBinId : null,
    expected_upper: result.ok ? result.upperBinId : null,
  });
}

function fundedVectorRows(rows: FundedBoundsRow[]): void {
  // Lean pins / PR #887 field shapes.
  addFunded(rows, "lean-two-sided-unchanged", 4966, 5034, 5000, 0, false);
  addFunded(rows, "lean-two-sided-forced-ignored", 4966, 5034, 5000, 0, true);
  addFunded(rows, "lean-single-sided-y-pilly", -484, -416, -450, 1, false);
  addFunded(rows, "lean-single-sided-y-already-below", 4970, 4978, 5000, 1, false);
  addFunded(rows, "lean-single-sided-y-upper-edge", 4980, 5000, 5000, 1, false);
  addFunded(rows, "lean-single-sided-y-wholly-above", 5006, 5016, 5000, 1, false);
  addFunded(rows, "lean-single-sided-x-symmetric", 4966, 5034, 5000, 2, false);
  addFunded(rows, "lean-single-sided-x-already-above", 5002, 5020, 5000, 2, false);
  addFunded(rows, "lean-single-sided-x-lower-edge", 5000, 5020, 5000, 2, false);
  addFunded(rows, "lean-single-sided-x-wholly-below", 4980, 4994, 5000, 2, false);
  addFunded(rows, "lean-forced-y-overhang", 4980, 5020, 5000, 1, true);
  addFunded(rows, "lean-forced-y-already-below", 4970, 4978, 5000, 1, true);
  addFunded(rows, "lean-forced-y-no-room", 4999, 5020, 5000, 1, true);
  addFunded(rows, "lean-forced-y-upper-edge", 4980, 5000, 5000, 1, true);
  addFunded(rows, "lean-forced-x-overhang", 4980, 5020, 5000, 2, true);
  addFunded(rows, "lean-forced-x-already-above", 5002, 5020, 5000, 2, true);
  addFunded(rows, "lean-forced-x-no-room", 4980, 5001, 5000, 2, true);
  addFunded(rows, "lean-forced-x-lower-edge", 5000, 5020, 5000, 2, true);
  addFunded(rows, "inverted-two-sided", 5020, 4980, 5000, 0, false);
  addFunded(rows, "negative-two-sided", -200, -100, -150, 0, false);
  addFunded(rows, "negative-forced-y-overhang", -490, -400, -450, 1, true);
  addFunded(rows, "negative-forced-x-overhang", -490, -400, -450, 2, true);
}

function fundedBoundaryRows(rows: FundedBoundsRow[]): void {
  for (const active of [5_000, -450]) {
    const ranges: ReadonlyArray<readonly [number, number]> = [
      [active - 20, active + 20],
      [active - 20, active],
      [active, active + 20],
      [active - 10, active - 2],
      [active + 2, active + 10],
      [active - 1, active - 1],
      [active + 1, active + 1],
      [active - 2, active + 2],
      [active + 10, active - 10],
      [active - 1, active + 20],
      [active - 20, active + 1],
    ];
    for (const [lower, upper] of ranges) {
      for (let mode = 0; mode <= 2; mode += 1) {
        for (const forced of [false, true]) {
          addFunded(
            rows,
            `boundary-active${active}-l${lower}-u${upper}-m${mode}-f${forced ? 1 : 0}`,
            lower,
            upper,
            active,
            mode,
            forced,
          );
        }
      }
    }
  }
}

function fundedSeededRows(rows: FundedBoundsRow[]): void {
  const rand = seeded(0xf00d);
  for (let i = 0; i < 120; i += 1) {
    const active = Math.floor(rand() * 400) - 200;
    const lower = active - Math.floor(rand() * 30) + Math.floor(rand() * 10);
    const upper = active + Math.floor(rand() * 30) - Math.floor(rand() * 10);
    const mode = Math.floor(rand() * 3);
    const forced = rand() > 0.5;
    addFunded(rows, `seeded-${i}`, lower, upper, active, mode, forced);
  }
}

// ─── OOR side classification (P0-1) ──────────────────────────────────────────

function addOor(
  rows: OorSideRow[],
  name: string,
  lower: number,
  upper: number,
  active: number,
): void {
  rows.push({
    name,
    lower,
    upper,
    active,
    expected_side: classifyOorSide(lower, upper, active),
  });
}

function oorRows(rows: OorSideRow[]): void {
  // Pilly case + boundary pins from Laws.lean.
  addOor(rows, "pilly-above", -484, -450, -427);
  addOor(rows, "pilly-upper-edge-in-range", -484, -450, -450);
  addOor(rows, "pilly-middle-in-range", -484, -450, -460);
  addOor(rows, "pilly-below", -484, -450, -485);
  addOor(rows, "positive-above", 4980, 5020, 5021);
  addOor(rows, "positive-below", 4980, 5020, 4979);
  addOor(rows, "positive-middle-in-range", 4980, 5020, 5000);
  addOor(rows, "positive-lower-edge-in-range", 4980, 5020, 4980);
  addOor(rows, "positive-upper-edge-in-range", 4980, 5020, 5020);
  addOor(rows, "degenerate-at-active", 0, 0, 0);
  addOor(rows, "degenerate-above", 0, 0, 1);
  addOor(rows, "degenerate-below", 0, 0, -1);
  addOor(rows, "inverted-branch-order-above", 5020, 4980, 5000);

  for (const [lower, upper] of [
    [4980, 5020],
    [-484, -450],
    [0, 0],
  ] as const) {
    for (const active of [lower - 2, lower - 1, lower, upper, upper + 1, upper + 2]) {
      addOor(rows, `boundary-${lower}-${upper}-at-${active}`, lower, upper, active);
    }
  }

  const rand = seeded(0x00a2);
  for (let i = 0; i < 100; i += 1) {
    const lower = Math.floor(rand() * 400) - 200;
    const upper = lower + Math.floor(rand() * 40);
    const active = lower - 3 + Math.floor(rand() * 47);
    addOor(rows, `seeded-${i}`, lower, upper, active);
  }
}

const rows: Row[] = [];
leanVectorRows(rows);
boundaryRows(rows);
seededRows(rows);

const fundedBounds: FundedBoundsRow[] = [];
fundedVectorRows(fundedBounds);
fundedBoundaryRows(fundedBounds);
fundedSeededRows(fundedBounds);

const oorSide: OorSideRow[] = [];
oorRows(oorSide);

function dedupeByInput<T>(rows: readonly T[], signature: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = signature(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const cases = dedupeByInput(rows, (r) => JSON.stringify([r.dip_offset, r.half_width]));
const funded_bounds = dedupeByInput(fundedBounds, (r) =>
  JSON.stringify([r.mode, r.forced, r.lower, r.upper, r.active]),
);
const oor_side = dedupeByInput(oorSide, (r) => JSON.stringify([r.lower, r.upper, r.active]));

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases, funded_bounds, oor_side }, null, 2)}\n`);
process.stdout.write(
  `entry-band fixture: ${cases.length} band + ${funded_bounds.length} funded_bounds + ${oor_side.length} oor_side rows\n`,
);
