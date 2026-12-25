// Generates the Blood parity fixture table for the runner-guard integer
// kernels (`native/blood/runner_guard_kernels.blood`).
//
// Oracles:
// - `isRunnerLaunchEntry` in `engine/cycle/entry-geometry.ts`
// - `scaleInBandLeg` / `scaleInTopUpLegUsd` in `engine/launch-position.ts`
// - `isNetBleedInRange` in `engine/cycle/launch-helpers.ts`
// - `isKnownFallingKnife` / `FALLING_KNIFE_DROP_PCT` in `engine/scan-set.ts`
// Expected values are the TS oracles' verdicts, so the fixture cannot drift.
//
// Regenerate with: bun run scripts/blood/gen-runner-guard-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isRunnerLaunchEntry } from "../../engine/cycle/entry-geometry.js";
import { scaleInBandLeg, scaleInTopUpLegUsd } from "../../engine/launch-position.js";
import { isNetBleedInRange } from "../../engine/cycle/launch-helpers.js";
import { FALLING_KNIFE_DROP_PCT, isKnownFallingKnife } from "../../engine/scan-set.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/runner-guard-cases.json",
);

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function safeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`runner-guard fixture ${label} is not a safe integer: ${value}`);
  }
  return value;
}

interface RunnerProvenanceRow {
  readonly name: string;
  readonly mode_enabled: boolean;
  readonly is_launch: boolean;
  readonly in_launch_scan: boolean;
  readonly runner: boolean;
  readonly expected_provenance: boolean;
}

interface ScaleInBandRow {
  readonly name: string;
  readonly lower_bin: number;
  readonly upper_bin: number;
  readonly active_bin: number;
  readonly expected_side: number;
}

interface ScaleInTopupRow {
  readonly name: string;
  readonly side: number;
  readonly top_cents: number;
  readonly expected_x_cents: number;
  readonly expected_y_cents: number;
}

interface NetBleedRangeRow {
  readonly name: string;
  readonly active_bin: number;
  readonly lower_bin: number;
  readonly upper_bin: number;
  readonly expected_in_range: boolean;
}

interface FallingKnifeRow {
  readonly name: string;
  readonly drift_known: boolean;
  readonly has_non_major: boolean;
  readonly change_known: boolean;
  readonly change_neg: boolean;
  readonly change_mag: number;
  readonly floor_mag: number;
  readonly expected_blocks: boolean;
}

const runnerProvenance: RunnerProvenanceRow[] = [];
const scaleInBand: ScaleInBandRow[] = [];
const scaleInTopup: ScaleInTopupRow[] = [];
const netBleedRange: NetBleedRangeRow[] = [];
const fallingKnife: FallingKnifeRow[] = [];

// ─── runner_provenance ───────────────────────────────────────────────────────

function addRunnerProvenance(
  name: string,
  modeEnabled: boolean,
  isLaunch: boolean,
  inLaunchScan: boolean,
  runner: boolean,
): void {
  runnerProvenance.push({
    name,
    mode_enabled: modeEnabled,
    is_launch: isLaunch,
    in_launch_scan: inLaunchScan,
    runner,
    expected_provenance: isRunnerLaunchEntry(
      modeEnabled,
      isLaunch ? "launch" : undefined,
      inLaunchScan,
      runner,
    ),
  });
}

function buildRunnerProvenance(): void {
  for (const modeEnabled of [false, true]) {
    for (const isLaunch of [false, true]) {
      for (const inLaunchScan of [false, true]) {
        for (const runner of [false, true]) {
          addRunnerProvenance(
            `table-e${modeEnabled ? 1 : 0}-l${isLaunch ? 1 : 0}-s${inLaunchScan ? 1 : 0}-r${runner ? 1 : 0}`,
            modeEnabled,
            isLaunch,
            inLaunchScan,
            runner,
          );
        }
      }
    }
  }
}

// ─── scale_in_band_side ──────────────────────────────────────────────────────

const LEG_CODES: Readonly<Record<"y" | "x" | "both", number>> = {
  y: 0,
  x: 1,
  both: 2,
};

function addScaleInBand(name: string, activeBin: number, lowerBin: number, upperBin: number): void {
  const active = safeInt(activeBin, `${name}.active_bin`);
  const lower = safeInt(lowerBin, `${name}.lower_bin`);
  const upper = safeInt(upperBin, `${name}.upper_bin`);
  const leg = scaleInBandLeg({
    activeBinId: active,
    newLowerBinId: lower,
    newUpperBinId: upper,
  });
  scaleInBand.push({
    name,
    lower_bin: lower,
    upper_bin: upper,
    active_bin: active,
    expected_side: LEG_CODES[leg],
  });
}

function buildScaleInBand(): void {
  // Lean concrete vectors from Laws.lean (`scale_in_band_*`).
  addScaleInBand("lean-below-band", 5_000, 4_872, 4_882);
  addScaleInBand("lean-above-band", 5_000, 5_010, 5_020);
  addScaleInBand("lean-straddling", 5_000, 4_999, 5_001);
  addScaleInBand("lean-upper-edge-touching-y", 5_000, 4_990, 5_000);
  addScaleInBand("lean-lower-edge-touching-both", 5_000, 5_000, 5_010);
  addScaleInBand("negative-below-band", -200, -216, -206);
  addScaleInBand("negative-straddling", -210, -216, -206);
  addScaleInBand("negative-above-band", -220, -216, -206);

  const offsets: ReadonlyArray<readonly [number, number]> = [
    [-10, -5],
    [-5, -1],
    [-5, 0],
    [-2, -1],
    [-1, 0],
    [0, 0],
    [0, 1],
    [1, 5],
    [5, 10],
    [-10, 10],
    [-1, 1],
  ];
  for (const active of [-5_000, -210, 0, 5_000]) {
    for (const [dl, du] of offsets) {
      addScaleInBand(`boundary-a${active}-l${dl}-u${du}`, active, active + dl, active + du);
    }
  }

  const rand = seeded(0x5ca1e);
  for (let i = 0; i < 80; i += 1) {
    const active = Math.floor(rand() * 20_000) - 10_000;
    const lowOffset = Math.floor(rand() * 100) - 50;
    const highOffset = lowOffset + Math.floor(rand() * 100);
    addScaleInBand(`seeded-${i}`, active, active + lowOffset, active + highOffset);
  }
}

// ─── scale_in_topup_x / scale_in_topup_y ─────────────────────────────────────

const LEG_NAMES = ["y", "x", "both"] as const;

function addScaleInTopup(name: string, side: number, topCents: number): void {
  const top = safeInt(topCents, `${name}.top_cents`);
  if (top % 2 !== 0) {
    throw new Error(`top-up fixture ${name} must use an even-cent top: ${top}`);
  }
  const legName = LEG_NAMES[side];
  if (legName === undefined) {
    throw new Error(`top-up fixture ${name} has invalid side: ${side}`);
  }
  const ts = scaleInTopUpLegUsd(legName, top / 100);
  const x = safeInt(Math.round(ts.xUsd * 100), `${name}.expected_x_cents`);
  const y = safeInt(Math.round(ts.yUsd * 100), `${name}.expected_y_cents`);
  if (x + y !== top) {
    throw new Error(`top-up oracle lost cents for ${name}: ${x} + ${y} != ${top}`);
  }
  if (Math.abs(ts.xUsd * 100 - x) > 1e-6 || Math.abs(ts.yUsd * 100 - y) > 1e-6) {
    throw new Error(`top-up oracle projection is not exact cents for ${name}`);
  }
  scaleInTopup.push({
    name,
    side,
    top_cents: top,
    expected_x_cents: x,
    expected_y_cents: y,
  });
}

function buildScaleInTopup(): void {
  const tops = [0, 2, 4, 10, 100, 1_000, 10_000, 100_000, 999_998, 1_000_000];
  for (const top of tops) {
    for (let side = 0; side <= 2; side += 1) {
      addScaleInTopup(`boundary-s${side}-t${top}`, side, top);
    }
  }
  const rand = seeded(0x7099);
  for (let i = 0; i < 60; i += 1) {
    const top = 2 * Math.floor(rand() * 2_500_000);
    addScaleInTopup(`seeded-${i}`, i % 3, top);
  }
}

// ─── net_bleed_in_range ──────────────────────────────────────────────────────

function addNetBleedRange(
  name: string,
  activeBin: number,
  lowerBin: number,
  upperBin: number,
): void {
  const active = safeInt(activeBin, `${name}.active_bin`);
  const lower = safeInt(lowerBin, `${name}.lower_bin`);
  const upper = safeInt(upperBin, `${name}.upper_bin`);
  netBleedRange.push({
    name,
    active_bin: active,
    lower_bin: lower,
    upper_bin: upper,
    expected_in_range: isNetBleedInRange(active, lower, upper),
  });
}

function buildNetBleedRange(): void {
  // Lean concrete vectors from Laws.lean (`net_bleed_*_range`).
  const vectors: ReadonlyArray<readonly [string, number, number, number]> = [
    ["lean-etchy-above-range", -198, -216, -206],
    ["lean-below-range", -220, -216, -206],
    ["lean-lower-edge", -216, -216, -206],
    ["lean-upper-edge", -206, -216, -206],
    ["lean-inside-negative", -198, -206, -190],
    ["positive-inside", 5_000, 4_980, 5_020],
    ["positive-above", 5_021, 4_980, 5_020],
    ["positive-below", 4_979, 4_980, 5_020],
    ["point-range-inside", 5_000, 5_000, 5_000],
  ];
  for (const [name, active, lower, upper] of vectors) {
    addNetBleedRange(name, active, lower, upper);
  }

  for (let active = -222; active <= -200; active += 1) {
    addNetBleedRange(`boundary-negative-a${active}`, active, -216, -206);
  }
  for (let active = 4_978; active <= 5_022; active += 1) {
    addNetBleedRange(`boundary-positive-a${active}`, active, 4_980, 5_020);
  }
  for (let active = 4_998; active <= 5_002; active += 1) {
    addNetBleedRange(`boundary-point-a${active}`, active, 5_000, 5_000);
  }

  const rand = seeded(0xb1eed);
  for (let i = 0; i < 80; i += 1) {
    const active = Math.floor(rand() * 20_000) - 10_000;
    const lower = active - 20 + Math.floor(rand() * 40);
    const upper = lower + Math.floor(rand() * 40);
    addNetBleedRange(`seeded-${i}`, active, lower, upper);
  }
}

// ─── falling_knife_blocks ────────────────────────────────────────────────────

function addFallingKnife(
  name: string,
  driftKnown: boolean,
  hasNonMajor: boolean,
  changePct: number | null,
  dropFloorPct: number = FALLING_KNIFE_DROP_PCT,
): void {
  const changeKnown = changePct !== null && Number.isFinite(changePct);
  const changeNeg = changeKnown && changePct < 0;
  const changeMag = changeKnown ? Math.round(Math.abs(changePct) * 10_000) : 0;
  const floorMag = Math.round(dropFloorPct * 10_000);
  const expected = isKnownFallingKnife({
    driftKnown,
    changePct,
    hasNonMajorLeg: hasNonMajor,
    dropFloorPct,
  });
  const projected = !driftKnown && hasNonMajor && changeKnown && changeNeg && floorMag < changeMag;
  if (expected !== projected) {
    throw new Error(
      `falling-knife TS oracle drifted from the 1e-4 projection for ${name}: ${String(expected)} vs ${String(projected)}`,
    );
  }
  fallingKnife.push({
    name,
    drift_known: driftKnown,
    has_non_major: hasNonMajor,
    change_known: changeKnown,
    change_neg: changeNeg,
    change_mag: changeMag,
    floor_mag: floorMag,
    expected_blocks: expected,
  });
}

function bit(value: boolean): number {
  return value ? 1 : 0;
}

function addFallingKnifeVectors(): void {
  // Vectors from the Lean parity suite (`isKnownFallingKnife` boundaries).
  addFallingKnife("vector-drop-beyond-floor", false, true, -0.3);
  addFallingKnife("vector-at-floor-boundary", false, true, -FALLING_KNIFE_DROP_PCT);
  addFallingKnife("vector-one-grid-over-floor", false, true, -0.2501);
  addFallingKnife("vector-one-grid-under-floor", false, true, -0.2499);
  addFallingKnife("vector-no-non-major", false, false, -0.5);
  addFallingKnife("vector-known-drift", true, true, -0.5);
  addFallingKnife("vector-null-change", false, true, null);
  addFallingKnife("vector-zero-change", false, true, 0);
  addFallingKnife("vector-positive-change", false, true, 0.5);
  addFallingKnife("zero-floor-drop-blocks", false, true, -0.5, 0);
  addFallingKnife("zero-floor-zero-change-quiet", false, true, 0, 0);
  addFallingKnife("zero-floor-one-grid-drop-blocks", false, true, -0.0001, 0);
  addFallingKnife("custom-half-floor-blocks", false, true, -0.5001, 0.5);
  addFallingKnife("custom-half-floor-boundary-quiet", false, true, -0.5, 0.5);
}

function addFallingKnifeTable(): void {
  // Full truth table over the four flag inputs.
  for (const driftKnown of [false, true]) {
    for (const hasNonMajor of [false, true]) {
      for (const changeKnown of [false, true]) {
        for (const changeNeg of [false, true]) {
          const changePct = changeKnown ? (changeNeg ? -0.3 : 0.3) : null;
          addFallingKnife(
            `table-d${bit(driftKnown)}-m${bit(hasNonMajor)}-k${bit(changeKnown)}-n${bit(changeNeg)}`,
            driftKnown,
            hasNonMajor,
            changePct,
          );
        }
      }
    }
  }
}

function addFallingKnifeBoundaries(): void {
  for (const floorMag of [0, 1_000, 2_500, 5_000]) {
    const floorPct = floorMag / 10_000;
    const start = Math.max(1, floorMag - 2);
    for (let mag = start; mag <= floorMag + 2; mag += 1) {
      addFallingKnife(`boundary-floor${floorMag}-mag${mag}`, false, true, -mag / 10_000, floorPct);
    }
  }
}

function addFallingKnifeSeeded(): void {
  const rand = seeded(0xfa11);
  const floorMags = [0, 1_000, 2_500, 5_000, 10_000];
  for (let i = 0; i < 60; i += 1) {
    const floorMag = floorMags[Math.floor(rand() * floorMags.length)] ?? 2_500;
    const mag = Math.floor(rand() * 15_000);
    const negative = rand() < 0.7;
    const changePct = negative ? -mag / 10_000 : mag / 10_000;
    addFallingKnife(`seeded-${i}`, rand() < 0.25, rand() < 0.7, changePct, floorMag / 10_000);
  }
}

function buildFallingKnife(): void {
  addFallingKnifeVectors();
  addFallingKnifeTable();
  addFallingKnifeBoundaries();
  addFallingKnifeSeeded();
}

buildRunnerProvenance();
buildScaleInBand();
buildScaleInTopup();
buildNetBleedRange();
buildFallingKnife();

const fixture = {
  runner_provenance: runnerProvenance,
  scale_in_band: scaleInBand,
  scale_in_topup: scaleInTopup,
  net_bleed_range: netBleedRange,
  falling_knife: fallingKnife,
};

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
const total =
  runnerProvenance.length +
  scaleInBand.length +
  scaleInTopup.length +
  netBleedRange.length +
  fallingKnife.length;
process.stdout.write(
  `runner-guards fixture: ${total} rows (provenance=${runnerProvenance.length}, band=${scaleInBand.length}, topup=${scaleInTopup.length}, range=${netBleedRange.length}, knife=${fallingKnife.length})\n`,
);
