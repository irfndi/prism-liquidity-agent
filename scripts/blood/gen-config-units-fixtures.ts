// Generates the Blood parity fixture table for the Issue #888 Phase 2 config
// unit kernels (`native/blood/config_units_kernels.blood`).
//
// Oracles:
// - `engine/volatility-units.ts` (`volatilityPriceBpsMilli`,
//   `isHighVolatilityPriceBpsMilli`)
// - `engine/config/cycle-units.ts` (`effectiveCyclesForDuration`)
//
// Expected values are the TS oracles' verdicts on the integer grids, so the
// fixture cannot drift from them. `scripts/blood/parity-config-units.ts`
// recomputes every expected value on each gate run (staleness check) and diffs
// the Blood output.
//
// Regenerate with: bun run scripts/blood/gen-config-units-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isHighVolatilityPriceBpsMilli,
  volatilityPriceBpsMilli,
} from "../../engine/volatility-units.js";
import { effectiveCyclesForDuration } from "../../engine/config/cycle-units.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/config-units-cases.json",
);

interface VolatilityRow {
  readonly name: string;
  readonly stddev_milli_bins: number;
  readonly bin_step_bps: number;
  readonly threshold_bps: number;
  readonly expected_price_bps_milli: number;
  readonly expected_high: boolean;
}

interface CycleRow {
  readonly name: string;
  readonly duration_ms: number;
  readonly cycle_ms: number;
  readonly expected_effective_cycles: number;
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addVolatility(
  rows: VolatilityRow[],
  name: string,
  stddevMilliBins: number,
  binStepBps: number,
  thresholdBps: number,
): void {
  const price = volatilityPriceBpsMilli(stddevMilliBins, binStepBps);
  if (price === null) {
    throw new Error(`volatility oracle rejected fixture input ${name}`);
  }
  rows.push({
    name,
    stddev_milli_bins: stddevMilliBins,
    bin_step_bps: binStepBps,
    threshold_bps: thresholdBps,
    expected_price_bps_milli: price,
    expected_high: isHighVolatilityPriceBpsMilli(stddevMilliBins, binStepBps, thresholdBps),
  });
}

function addCycle(rows: CycleRow[], name: string, durationMs: number, cycleMs: number): void {
  rows.push({
    name,
    duration_ms: durationMs,
    cycle_ms: cycleMs,
    expected_effective_cycles: effectiveCyclesForDuration(durationMs, cycleMs),
  });
}

const volatility: VolatilityRow[] = [];
const cycles: CycleRow[] = [];

// Lean boundary vectors from `Laws.lean`.
addVolatility(volatility, "lean-zero-price-pin", 0, 100, 0);
addVolatility(volatility, "lean-zero-stddev-positive-threshold", 0, 100, 5);
addVolatility(volatility, "lean-equality-pin", 50_000, 1, 50);
addVolatility(volatility, "lean-below-equality-pin", 49_999, 1, 50);
addVolatility(volatility, "lean-binstep1-100bps", 100_000, 1, 100);
addVolatility(volatility, "lean-binstep100-100bps", 1_000, 100, 100);
addVolatility(volatility, "lean-binstep1-101bps-false", 100_000, 1, 101);
addVolatility(volatility, "lean-binstep100-101bps-false", 1_000, 100, 101);
addVolatility(volatility, "lean-100x-skew-legacy-5bins-binstep1", 5_000, 1, 500);
addVolatility(volatility, "lean-100x-skew-legacy-5bins-binstep100", 5_000, 100, 500);

// Integer grid: binStep × stddev × threshold boundaries.
const binSteps = [1, 2, 4, 10, 20, 50, 100, 200] as const;
const stddevMilliBins = [0, 1, 999, 1_000, 2_500, 10_000, 50_000, 100_000, 1_000_000] as const;
const thresholds = [0, 1, 10, 50, 100, 500, 501, 10_000] as const;
for (const binStep of binSteps) {
  for (const stddev of stddevMilliBins) {
    for (const threshold of thresholds) {
      addVolatility(
        volatility,
        `grid-bs${binStep}-std${stddev}-thr${threshold}`,
        stddev,
        binStep,
        threshold,
      );
    }
  }
}

const vRand = seeded(0xc0ffee);
for (let i = 0; i < 120; i += 1) {
  const stddev = Math.floor(vRand() * 1_000_001);
  const binStep = 1 + Math.floor(vRand() * 200);
  const threshold = Math.floor(vRand() * 10_001);
  addVolatility(volatility, `seeded-v${i}`, stddev, binStep, threshold);
}

// Cycle pins from `Laws.lean`.
addCycle(cycles, "lean-zero-duration", 0, 600_000);
addCycle(cycles, "lean-zero-duration-zero-cycle", 0, 0);
addCycle(cycles, "lean-oor-grace-default", 1_800_000, 600_000);
addCycle(cycles, "lean-recovery-default", 6_000_000, 600_000);
addCycle(cycles, "lean-trailing-default", 1_200_000, 600_000);
addCycle(cycles, "lean-runner-default", 1_200_000, 600_000);
addCycle(cycles, "lean-fast-minute", 1_200_000, 60_000);
addCycle(cycles, "lean-fast-10s", 1_200_000, 10_000);
addCycle(cycles, "lean-min-floor-sub-cycle", 1, 600_000);
addCycle(cycles, "lean-zero-cycle-fallback", 1, 0);
addCycle(cycles, "lean-one-ms-cycle", 600_000, 1);

const durations = [
  0, 1, 9_999, 10_000, 60_000, 120_000, 600_000, 1_200_000, 1_800_000, 2_400_000, 6_000_000,
  86_400_000,
] as const;
const cadences = [1, 10_000, 60_000, 120_000, 600_000, 1_800_000, 3_600_000] as const;
for (const duration of durations) {
  for (const cadence of cadences) {
    addCycle(cycles, `grid-dur${duration}-cyc${cadence}`, duration, cadence);
  }
}

const cRand = seeded(0xdecaf);
for (let i = 0; i < 80; i += 1) {
  const duration = Math.floor(cRand() * 10_000_001);
  const cadence = 1 + Math.floor(cRand() * 3_600_000);
  addCycle(cycles, `seeded-c${i}`, duration, cadence);
}

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ volatility, cycles }, null, 2)}\n`, "utf8");
process.stderr.write(
  `config-units fixture: ${volatility.length} volatility + ${cycles.length} cycles rows\n`,
);
