// Generates the Blood parity fixture table for the TVL threshold integer
// comparison kernels (`native/blood/tvl_threshold_kernels.blood`).
//
// Oracle: `engine/fixed-usd.ts` — `usdBelowUsdThreshold`,
// `usdAboveScaledThreshold` and `compareUsdMicroTimes`, the exact helpers the
// pre-filter, candidate gate, hot-window depth band and market gate now call
// (money-float audit F8). Expected values are the TS oracle's verdicts, so the
// fixture cannot drift from it.
//
// Regenerate with: bun run scripts/blood/gen-tvl-threshold-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareUsdMicroTimes,
  usdAboveScaledThreshold,
  usdBelowUsdThreshold,
  usdToMicroUsd,
  usdToMicroUsdScaled,
} from "../../engine/fixed-usd.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/tvl-threshold-cases.json",
);

const MICRO = 1e-6;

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
  readonly tvl_usd: number;
  readonly floor_usd: number;
  readonly entry_usd: number;
  readonly min_share_pct: number;
  readonly max_share_pct: number;
  readonly min_pool_tvl_usd: number;
  readonly max_pool_tvl_usd: number;
  readonly tvl_micro: number;
  readonly floor_micro: number;
  readonly floor2_micro: number;
  readonly entry_micro: number;
  readonly min_share_ppm: number;
  readonly max_share_ppm: number;
  readonly min_pool_tvl_micro: number;
  readonly max_pool_tvl_micro: number;
  readonly expected_below_floor: boolean;
  readonly expected_above_two_x: boolean;
  readonly expected_below_min_share: boolean;
  readonly expected_above_max_share: boolean;
  readonly expected_inside_depth_band: boolean;
  readonly expected_empty_band: boolean;
}

interface CaseInput {
  readonly tvlUsd: number;
  readonly floorUsd: number;
  readonly entryUsd: number;
  readonly minSharePct: number;
  readonly maxSharePct: number;
  readonly minPoolTvlUsd: number;
  readonly maxPoolTvlUsd: number;
}

function micro(value: number): bigint {
  const quantized = usdToMicroUsd(value);
  if (quantized === null || quantized < 0n) {
    throw new Error(`fixture value not quantizable to a u64 micro-USD: ${value}`);
  }
  return quantized;
}

function ppm(share: number): number {
  return Math.round(share * 1_000_000);
}

const seenInputs = new Set<string>();

function addRow(rows: Row[], name: string, input: CaseInput): void {
  const inputKey = JSON.stringify(input);
  if (seenInputs.has(inputKey)) return;
  seenInputs.add(inputKey);
  const tvlMicro = micro(input.tvlUsd);
  const floorMicro = micro(input.floorUsd);
  const floor2Micro = usdToMicroUsdScaled(input.floorUsd, 2) ?? 0n;
  const entryMicro = micro(input.entryUsd);
  const minPoolMicro = micro(input.minPoolTvlUsd);
  const maxPoolMicro = micro(input.maxPoolTvlUsd);
  const minSharePpm = ppm(input.minSharePct);
  const maxSharePpm = ppm(input.maxSharePct);
  const minSharePct = minSharePpm / 1_000_000;
  const maxSharePct = maxSharePpm / 1_000_000;
  const belowFloor = usdBelowUsdThreshold(input.tvlUsd, Number(tvlMicro), input.floorUsd);
  const aboveTwoX = usdAboveScaledThreshold(input.tvlUsd, Number(tvlMicro), input.floorUsd, 2);
  const belowMinShare = compareUsdMicroTimes(tvlMicro, maxSharePct, entryMicro) === -1;
  const aboveMaxShare = compareUsdMicroTimes(tvlMicro, minSharePct, entryMicro) === 1;
  const inside =
    !usdBelowUsdThreshold(input.tvlUsd, Number(tvlMicro), input.minPoolTvlUsd) &&
    !usdAboveScaledThreshold(input.tvlUsd, Number(tvlMicro), input.maxPoolTvlUsd, 1) &&
    !belowMinShare &&
    !aboveMaxShare;
  const shareCeilingBelow = compareUsdMicroTimes(minPoolMicro, minSharePct, entryMicro) === 1;
  const empty = shareCeilingBelow || minPoolMicro > maxPoolMicro;
  rows.push({
    name,
    tvl_usd: input.tvlUsd,
    floor_usd: input.floorUsd,
    entry_usd: input.entryUsd,
    min_share_pct: minSharePct,
    max_share_pct: maxSharePct,
    min_pool_tvl_usd: input.minPoolTvlUsd,
    max_pool_tvl_usd: input.maxPoolTvlUsd,
    tvl_micro: Number(tvlMicro),
    floor_micro: Number(floorMicro),
    floor2_micro: Number(floor2Micro),
    entry_micro: Number(entryMicro),
    min_share_ppm: minSharePpm,
    max_share_ppm: maxSharePpm,
    min_pool_tvl_micro: Number(minPoolMicro),
    max_pool_tvl_micro: Number(maxPoolMicro),
    expected_below_floor: belowFloor,
    expected_above_two_x: aboveTwoX,
    expected_below_min_share: belowMinShare,
    expected_above_max_share: aboveMaxShare,
    expected_inside_depth_band: inside,
    expected_empty_band: empty,
  });
}

const BASE: CaseInput = {
  tvlUsd: 100_000,
  floorUsd: 50_000,
  entryUsd: 30,
  minSharePct: 0.005,
  maxSharePct: 0.05,
  minPoolTvlUsd: 500,
  maxPoolTvlUsd: 25_000,
};

function floorBoundaryCases(rows: Row[]): void {
  const floors = [0, 0.001, 1, 500, 50_000, 12_345.6789, 2_000_000, 5e8];
  for (const floor of floors) {
    for (const [label, tvl] of [
      ["at", floor],
      ["below-1micro", Math.max(0, floor - MICRO)],
      ["below-halfmicro", Math.max(0, floor - 0.5 * MICRO)],
      ["above-1micro", floor + MICRO],
      ["two-x-at", floor * 2],
      ["two-x-above-1micro", floor * 2 + MICRO],
      ["two-x-below-1micro", Math.max(0, floor * 2 - MICRO)],
    ] as const) {
      addRow(rows, `floor-${floor}-${label}`, { ...BASE, floorUsd: floor, tvlUsd: tvl });
    }
  }
}

function hotWindowBoundaryCases(rows: Row[]): void {
  const configs = [
    {
      entryUsd: 30,
      minSharePct: 0.005,
      maxSharePct: 0.05,
      minPoolTvlUsd: 500,
      maxPoolTvlUsd: 25_000,
    },
    {
      entryUsd: 5,
      minSharePct: 0.001,
      maxSharePct: 0.5,
      minPoolTvlUsd: 20_000,
      maxPoolTvlUsd: 500_000,
    },
    {
      entryUsd: 123.45,
      minSharePct: 0.003333,
      maxSharePct: 0.0777,
      minPoolTvlUsd: 100,
      maxPoolTvlUsd: 1_000,
    },
    {
      entryUsd: 500,
      minSharePct: 0.001,
      maxSharePct: 0.5,
      minPoolTvlUsd: 1_000,
      maxPoolTvlUsd: 25_000,
    },
  ];
  for (const [index, config] of configs.entries()) {
    const minShareTvl = config.entryUsd / config.minSharePct;
    const maxShareTvl = config.entryUsd / config.maxSharePct;
    const depthCap = Math.min(config.maxPoolTvlUsd, minShareTvl);
    const boundaries = [
      config.minPoolTvlUsd,
      config.maxPoolTvlUsd,
      minShareTvl,
      maxShareTvl,
      depthCap,
    ];
    for (const [bIndex, boundary] of boundaries.entries()) {
      for (const [label, tvl] of [
        ["at", boundary],
        ["above-1micro", boundary + MICRO],
        ["below-1micro", Math.max(0, boundary - MICRO)],
      ] as const) {
        addRow(rows, `hot-${index}-b${bIndex}-${label}`, {
          ...BASE,
          ...config,
          tvlUsd: tvl,
          floorUsd: config.maxPoolTvlUsd,
        });
      }
    }
  }
}

function leanVectorCases(rows: Row[]): void {
  // Lean `candidate_gates` TVL leg (whole USD): 25_000 * 2 < 100_000.
  addRow(rows, "lean-candidate-100000-25000", {
    ...BASE,
    tvlUsd: 100_000,
    floorUsd: 25_000,
    minPoolTvlUsd: 25_000,
  });
  addRow(rows, "lean-candidate-at-2x-fails", {
    ...BASE,
    tvlUsd: 50_000,
    floorUsd: 25_000,
    minPoolTvlUsd: 25_000,
  });
  // Lean `hot_window_depth_band_empty`: empty share ceiling / max < min.
  addRow(rows, "lean-empty-share-ceiling", {
    ...BASE,
    tvlUsd: 3_000,
    minPoolTvlUsd: 6_000.000001,
    maxPoolTvlUsd: 25_000,
  });
  addRow(rows, "lean-empty-max-below-min", {
    ...BASE,
    tvlUsd: 3_000,
    minPoolTvlUsd: 500,
    maxPoolTvlUsd: 400,
  });
  addRow(rows, "lean-nonempty-band", {
    ...BASE,
    tvlUsd: 3_000,
    minPoolTvlUsd: 500,
    maxPoolTvlUsd: 25_000,
  });
}

function quirkCases(rows: Row[]): void {
  // 0.1 + 0.2 resolves to the decimal 0.3 at the micro-USD grid: equal to the
  // 0.3 floor, not strictly above.
  addRow(rows, "quirk-float-drift-equal-floor", {
    ...BASE,
    tvlUsd: 0.1 + 0.2,
    floorUsd: 0.3,
    entryUsd: 0.1,
    minSharePct: 0.1,
    maxSharePct: 0.5,
    minPoolTvlUsd: 0,
    maxPoolTvlUsd: 10,
  });
  addRow(rows, "quirk-half-micro-rounds-up", {
    ...BASE,
    tvlUsd: 50_000.0000005,
    floorUsd: 50_000.000001,
    entryUsd: 30,
    minPoolTvlUsd: 500,
    maxPoolTvlUsd: 25_000,
  });
  addRow(rows, "quirk-double-round-floor2", {
    ...BASE,
    floorUsd: 50_000.0000003,
    tvlUsd: 100_000.000001,
    minPoolTvlUsd: 500,
    maxPoolTvlUsd: 25_000,
  });
  addRow(rows, "quirk-double-round-floor2-above", {
    ...BASE,
    floorUsd: 50_000.0000003,
    tvlUsd: 100_000.000002,
    minPoolTvlUsd: 500,
    maxPoolTvlUsd: 25_000,
  });
  addRow(rows, "quirk-sub-micro-tvl", {
    ...BASE,
    tvlUsd: 1e-7,
    floorUsd: 0,
    entryUsd: 30,
    minPoolTvlUsd: 0,
    maxPoolTvlUsd: 25_000,
  });
  addRow(rows, "quirk-range-top-1e9", {
    ...BASE,
    tvlUsd: 1e9,
    floorUsd: 50_000,
    minPoolTvlUsd: 500,
    maxPoolTvlUsd: 500_000,
  });
  addRow(rows, "quirk-range-bottom-1e-3", {
    ...BASE,
    tvlUsd: 1e-3,
    floorUsd: 0,
    entryUsd: 0.001,
    minSharePct: 0.001,
    maxSharePct: 0.5,
    minPoolTvlUsd: 1e-3,
    maxPoolTvlUsd: 10,
  });
}

function seededCases(rows: Row[]): void {
  const rand = seeded(0xf8c5);
  for (let i = 0; i < 240; i += 1) {
    const tvlUsd = 10 ** (-3 + rand() * 12);
    const floorUsd = 10 ** (-3 + rand() * 9);
    const entryUsd = 5 + rand() * 495;
    const minSharePpm = 1000 + Math.floor(rand() * 499_000);
    const maxSharePpm = Math.max(minSharePpm, 1000 + Math.floor(rand() * 500_000));
    const minPoolTvlUsd = 10 ** (2 + rand() * 4);
    const maxPoolTvlUsd = minPoolTvlUsd * (0.5 + rand() * 5);
    addRow(rows, `seeded-${i}`, {
      tvlUsd,
      floorUsd,
      entryUsd,
      minSharePct: minSharePpm / 1_000_000,
      maxSharePct: maxSharePpm / 1_000_000,
      minPoolTvlUsd,
      maxPoolTvlUsd,
    });
  }
}

function cases(): Row[] {
  const rows: Row[] = [];
  floorBoundaryCases(rows);
  hotWindowBoundaryCases(rows);
  leanVectorCases(rows);
  quirkCases(rows);
  seededCases(rows);
  return rows;
}

export function buildFixture() {
  return cases();
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
