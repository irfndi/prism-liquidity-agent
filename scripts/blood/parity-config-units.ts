// Parity family: Issue #888 Phase 2 config unit kernels (volatility price-bps
// normalization + wall-clock cycle windows).
//
// TS oracle helpers are imported from the live modules; fixtures come from
// `scripts/blood/gen-config-units-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  isHighVolatilityPriceBpsMilli,
  volatilityPriceBpsMilli,
} from "../../engine/volatility-units.js";
import { effectiveCyclesForDuration } from "../../engine/config/cycle-units.js";

const nonNegInt = z.number().int().nonnegative();

const volatilityCase = z.object({
  name: z.string(),
  stddev_milli_bins: nonNegInt,
  bin_step_bps: nonNegInt,
  threshold_bps: nonNegInt,
  expected_price_bps_milli: nonNegInt,
  expected_high: z.boolean(),
});

const cycleCase = z.object({
  name: z.string(),
  duration_ms: nonNegInt,
  cycle_ms: nonNegInt,
  expected_effective_cycles: nonNegInt,
});

const configUnitsFixture = z.object({
  volatility: z.array(volatilityCase).min(1),
  cycles: z.array(cycleCase).min(1),
});

const volatilityRow = z.object({
  family: z.literal("volatility"),
  name: z.string(),
  price_bps_milli: nonNegInt,
  high: z.boolean(),
});

const cycleRow = z.object({
  family: z.literal("cycles"),
  name: z.string(),
  effective_cycles: nonNegInt,
});

const configUnitsRow = z.discriminatedUnion("family", [volatilityRow, cycleRow]);

type VolatilityCase = z.infer<typeof volatilityCase>;
type CycleCase = z.infer<typeof cycleCase>;
type ConfigUnitsFixture = z.infer<typeof configUnitsFixture>;
type ConfigUnitsRow = z.infer<typeof configUnitsRow>;

interface VolatilityExpectation {
  readonly priceBpsMilli: number;
  readonly high: boolean;
}

function volatilityExpect(c: VolatilityCase): VolatilityExpectation {
  const price = volatilityPriceBpsMilli(c.stddev_milli_bins, c.bin_step_bps);
  if (price === null) {
    throw new Error(`config-units TS oracle rejected fixture row ${c.name}`);
  }
  return {
    priceBpsMilli: price,
    high: isHighVolatilityPriceBpsMilli(c.stddev_milli_bins, c.bin_step_bps, c.threshold_bps),
  };
}

function cycleExpect(c: CycleCase): number {
  return effectiveCyclesForDuration(c.duration_ms, c.cycle_ms);
}

function checkFixtureText(f: ConfigUnitsFixture): Diff[] {
  const stale: Diff[] = [];
  for (const c of f.volatility) {
    const want = volatilityExpect(c);
    if (want.priceBpsMilli !== c.expected_price_bps_milli) {
      stale.push(
        `${c.name}.price_bps_milli: TS now ${want.priceBpsMilli}, fixture ${c.expected_price_bps_milli}`,
      );
    }
    if (want.high !== c.expected_high) {
      stale.push(`${c.name}.high: TS now ${String(want.high)}, fixture ${String(c.expected_high)}`);
    }
  }
  for (const c of f.cycles) {
    const want = cycleExpect(c);
    if (want !== c.expected_effective_cycles) {
      stale.push(
        `${c.name}.effective_cycles: TS now ${want}, fixture ${c.expected_effective_cycles}`,
      );
    }
  }
  return stale;
}

function rowMismatch(name: string, got: ConfigUnitsRow | undefined, index: number): Diff {
  if (got === undefined) return `${name}: row ${index} missing`;
  return `${name}: row ${index} is ${got.family}:${got.name}`;
}

function compareVolatility(
  cases: ReadonlyArray<VolatilityCase>,
  rows: ReadonlyArray<ConfigUnitsRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "volatility" || got.name !== c.name) {
      diffs.push(rowMismatch(c.name, got, current));
      continue;
    }
    const want = volatilityExpect(c);
    if (got.price_bps_milli !== want.priceBpsMilli) {
      diffs.push(
        `${c.name}.price_bps_milli: blood ${got.price_bps_milli} ts ${want.priceBpsMilli}`,
      );
    }
    if (got.high !== want.high) {
      diffs.push(`${c.name}.high: blood ${String(got.high)} ts ${String(want.high)}`);
    }
  }
  return index;
}

function compareCycles(
  cases: ReadonlyArray<CycleCase>,
  rows: ReadonlyArray<ConfigUnitsRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "cycles" || got.name !== c.name) {
      diffs.push(rowMismatch(c.name, got, current));
      continue;
    }
    const want = cycleExpect(c);
    if (got.effective_cycles !== want) {
      diffs.push(`${c.name}.effective_cycles: blood ${got.effective_cycles} ts ${want}`);
    }
  }
  return index;
}

function compareFixtureText(f: ConfigUnitsFixture, rows: ReadonlyArray<ConfigUnitsRow>): Diff[] {
  const expectedCount = f.volatility.length + f.cycles.length;
  if (rows.length !== expectedCount) {
    return [`row count blood=${rows.length} fixture=${expectedCount}`];
  }
  const diffs: Diff[] = [];
  let index = 0;
  index = compareVolatility(f.volatility, rows, index, diffs);
  compareCycles(f.cycles, rows, index, diffs);
  return diffs;
}

const configUnits = {
  id: "config-units",
  fixture: "fixtures/config-units-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = configUnitsFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`config-units fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = configUnitsFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`config-units fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(configUnitsRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`config-units blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareFixtureText(parsed.data, rowsParsed.data);
  },
};

export { configUnits };
