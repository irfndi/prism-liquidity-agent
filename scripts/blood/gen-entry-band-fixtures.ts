// Generates the Blood parity fixture table for the below-market entry-band
// margin kernels (`native/blood/entry_band_kernels.blood`).
//
// Oracle: `engine/entry-range-guard.ts` (`minDipOffsetBins`, `fitsBelowMarketBand`
// and the forced-Y `resolveEntryRangeSupport` verdict at active bin 5000 with
// `depositXAtomic=0n`, `depositYAtomic=1n`, `forcedSide: "y"`), plus the shared
// planner clamp `Math.min(raw, minDipOffsetBins(halfWidth))`. Expected values
// are the TS oracle's verdicts, so the fixture cannot drift from it.
//
// Regenerate with: bun run scripts/blood/gen-entry-band-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fitsBelowMarketBand,
  minDipOffsetBins,
  resolveEntryRangeSupport,
} from "../../engine/entry-range-guard.js";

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

const rows: Row[] = [];
leanVectorRows(rows);
boundaryRows(rows);
seededRows(rows);

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
process.stdout.write(`entry-band fixture: ${rows.length} rows\n`);
