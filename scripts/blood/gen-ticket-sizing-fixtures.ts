// Generates the Blood parity fixture table for the ticket/sizing integer
// comparison kernels (`native/blood/ticket_sizing_kernels.blood`).
//
// Frozen oracle: the committed fixture is the frozen contract for the
// Blood-primary min-ticket skip (the TypeScript oracle was retired). The cap/
// lane math still compares against the live TS helpers below (money-float
// audit F10). Percentages are quantized to integer ppm for the Blood kernel;
// the fixture inputs are on the ppm grid, and one off-grid row pins the
// rounding projection.
//
// Regenerate with: bun run scripts/blood/gen-ticket-sizing-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dynamicLaneMaxUsd, dynamicMaxEntrySizeUsd } from "../../engine/entry-sizing-replay.js";
import { compareUsdMicroTimes, usdToMicroUsd } from "../../engine/fixed-usd.js";
import { frozenApplyEntryPercentageCeiling as applyEntryPercentageCeiling } from "./oracle-ticket-sizing.js";

function nonNegativeFinite(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Frozen fixture-authoring copy of the retired min-ticket predicate. */
// oxlint-disable-next-line complexity -- frozen copy of the retired exact predicate.
function frozenBelowEffectiveMinTicket(
  sizeUsd: number | undefined,
  input: {
    readonly entrySizeFloorUsd?: number | null | undefined;
    readonly minEntrySizeUsd?: number | null | undefined;
    readonly minEntrySizePct?: number | null | undefined;
    readonly equityUsd?: number | null | undefined;
  },
): boolean {
  if (sizeUsd === undefined || !Number.isFinite(sizeUsd) || sizeUsd <= 0) return false;
  const sizeMicro = usdToMicroUsd(sizeUsd);
  if (sizeMicro === null || sizeMicro <= 0n) return false;
  for (const fixedUsd of [input.entrySizeFloorUsd, input.minEntrySizeUsd]) {
    const floorMicro = usdToMicroUsd(nonNegativeFinite(fixedUsd));
    if (floorMicro !== null && floorMicro > 0n && sizeMicro < floorMicro) return true;
  }
  const pct = nonNegativeFinite(input.minEntrySizePct);
  const equity = nonNegativeFinite(input.equityUsd);
  if (pct <= 0 || equity <= 0) return false;
  const equityMicro = usdToMicroUsd(equity);
  return equityMicro !== null && compareUsdMicroTimes(equityMicro, pct, sizeMicro) === 1;
}

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/ticket-sizing-cases.json",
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

function microUsd(value: number): number {
  const quantized = usdToMicroUsd(value);
  if (quantized === null || quantized < 0n) {
    throw new Error(`fixture value not quantizable to a u64 micro-USD: ${value}`);
  }
  return Number(quantized);
}

/** Percent × 1e6 on the integer ppm grid (the Blood kernel's factor domain). */
function ppm(pct: number): number {
  return Math.round(pct * 1_000_000);
}

interface CaseInput {
  readonly sizeMicro: number;
  readonly floorMicro: number;
  readonly staticMinMicro: number;
  readonly staticMaxMicro: number;
  readonly laneStaticMicro: number;
  readonly equityMicro: number;
  readonly minPctPpm: number;
  readonly maxPctPpm: number;
  readonly lanePctPpm: number;
}

interface Row {
  readonly name: string;
  readonly size_micro: number;
  readonly floor_micro: number;
  readonly static_min_micro: number;
  readonly static_max_micro: number;
  readonly lane_static_micro: number;
  readonly equity_micro: number;
  readonly min_pct_ppm: number;
  readonly max_pct_ppm: number;
  readonly lane_pct_ppm: number;
  readonly expected_below_fixed_min: boolean;
  readonly expected_below_min_ticket: boolean;
  readonly expected_capped_micro: number;
  readonly expected_clamped: boolean;
  readonly expected_max_cap_micro: number;
  readonly expected_lane_cap_micro: number;
}

const BASE: CaseInput = {
  sizeMicro: 25_000_000,
  floorMicro: 10_000_000,
  staticMinMicro: 25_000_000,
  staticMaxMicro: 500_000_000,
  laneStaticMicro: 100_000_000,
  equityMicro: 100_000_000_000,
  minPctPpm: 100_000,
  maxPctPpm: 400_000,
  lanePctPpm: 200_000,
};

function overrides(patch: Partial<CaseInput>): CaseInput {
  return { ...BASE, ...patch };
}

const seenInputs = new Set<string>();

function addRow(rows: Row[], name: string, input: CaseInput): void {
  const inputKey = JSON.stringify(input);
  if (seenInputs.has(inputKey)) return;
  seenInputs.add(inputKey);
  const sizeUsd = input.sizeMicro / 1_000_000;
  const floorUsd = input.floorMicro / 1_000_000;
  const staticMinUsd = input.staticMinMicro / 1_000_000;
  const staticMaxUsd = input.staticMaxMicro / 1_000_000;
  const laneStaticUsd = input.laneStaticMicro / 1_000_000;
  const equityUsd = input.equityMicro / 1_000_000;
  const minPct = input.minPctPpm / 1_000_000;
  const maxPct = input.maxPctPpm / 1_000_000;
  const lanePct = input.lanePctPpm / 1_000_000;
  const belowFixed = frozenBelowEffectiveMinTicket(sizeUsd, {
    entrySizeFloorUsd: floorUsd,
    minEntrySizeUsd: staticMinUsd,
  });
  const belowTicket = frozenBelowEffectiveMinTicket(sizeUsd, {
    entrySizeFloorUsd: floorUsd,
    minEntrySizeUsd: staticMinUsd,
    minEntrySizePct: minPct,
    equityUsd,
  });
  const capped = applyEntryPercentageCeiling(sizeUsd, equityUsd, maxPct);
  const cappedMicro = usdToMicroUsd(capped) ?? 0n;
  const maxCap = dynamicMaxEntrySizeUsd({
    equityUsd,
    maxEntrySizeUsd: staticMaxUsd,
    maxEntrySizePct: maxPct,
  });
  const laneCap = dynamicLaneMaxUsd({ equityUsd, staticUsd: laneStaticUsd, pct: lanePct });
  rows.push({
    name,
    size_micro: input.sizeMicro,
    floor_micro: input.floorMicro,
    static_min_micro: input.staticMinMicro,
    static_max_micro: input.staticMaxMicro,
    lane_static_micro: input.laneStaticMicro,
    equity_micro: input.equityMicro,
    min_pct_ppm: input.minPctPpm,
    max_pct_ppm: input.maxPctPpm,
    lane_pct_ppm: input.lanePctPpm,
    expected_below_fixed_min: belowFixed,
    expected_below_min_ticket: belowTicket,
    expected_capped_micro: Number(cappedMicro),
    expected_clamped: cappedMicro < BigInt(input.sizeMicro),
    expected_max_cap_micro: microUsd(maxCap),
    expected_lane_cap_micro: microUsd(laneCap),
  });
}

/** Fixed floor boundaries: size at/below/above each configured floor. */
function fixedFloorBoundaryRows(rows: Row[]): void {
  const floors = [0, 0.001, 1, 10, 25, 100, 10_000, 12_345.6789];
  for (const floor of floors) {
    const floorMicro = microUsd(floor);
    for (const [label, sizeMicro] of [
      ["zero", 0],
      ["below-1micro", Math.max(0, floorMicro - 1)],
      ["at", floorMicro],
      ["above-1micro", floorMicro + 1],
    ] as const) {
      addRow(
        rows,
        `fixed-${floor}-${label}-as-min`,
        overrides({ floorMicro: 0, staticMinMicro: floorMicro, minPctPpm: 0, sizeMicro }),
      );
      addRow(
        rows,
        `fixed-${floor}-${label}-as-floor`,
        overrides({ floorMicro, staticMinMicro: 0, minPctPpm: 0, sizeMicro }),
      );
    }
  }
}

/** Percentage floor boundaries over the plausible equity × MIN_ENTRY_SIZE_PCT grid. */
function pctFloorBoundaryRows(rows: Row[]): void {
  const equities = [0, 0.01, 60.39, 127, 1_000, 12_345.6789, 1_000_000];
  const pcts = [0, 0.0001, 0.003333, 0.05, 0.07, 0.1, 0.25, 0.4, 0.5, 1];
  for (const equity of equities) {
    for (const pct of pcts) {
      const equityMicro = microUsd(equity);
      const pctPpm = ppm(pct);
      const productMicro = Math.round((equityMicro * pctPpm) / 1_000_000);
      for (const [label, sizeMicro] of [
        ["below-1micro", Math.max(0, productMicro - 1)],
        ["at", productMicro],
        ["above-1micro", productMicro + 1],
      ] as const) {
        addRow(
          rows,
          `pct-floor-${equity}-${pct}-${label}`,
          overrides({
            floorMicro: 0,
            staticMinMicro: 0,
            minPctPpm: pctPpm,
            maxPctPpm: 0,
            equityMicro,
            sizeMicro,
          }),
        );
      }
    }
  }
}

/** Effective min-ticket max(floor, static min, equity × pct) combinations. */
function effectiveMinTicketRows(rows: Row[]): void {
  const configs = [
    { equity: 60.39, floor: 10, staticMin: 10, pct: 0.1 },
    { equity: 60.39, floor: 10, staticMin: 25, pct: 0 },
    { equity: 1_000, floor: 10, staticMin: 10, pct: 0.1 },
    { equity: 100, floor: 10, staticMin: 0, pct: 0.25 },
    { equity: 62.5, floor: 10, staticMin: 25, pct: 0.4 },
    { equity: 0, floor: 10, staticMin: 25, pct: 0.5 },
  ];
  for (const [index, config] of configs.entries()) {
    const equityMicro = microUsd(config.equity);
    const floorMicro = microUsd(config.floor);
    const staticMinMicro = microUsd(config.staticMin);
    const minPctPpm = ppm(config.pct);
    const pctMicro = Math.round((equityMicro * minPctPpm) / 1_000_000);
    const threshold = Math.max(floorMicro, staticMinMicro, pctMicro);
    for (const [label, sizeMicro] of [
      ["below-1micro", Math.max(0, threshold - 1)],
      ["at", threshold],
      ["above-1micro", threshold + 1],
    ] as const) {
      addRow(
        rows,
        `effective-${index}-${label}`,
        overrides({
          floorMicro,
          staticMinMicro,
          minPctPpm,
          equityMicro,
          sizeMicro,
        }),
      );
    }
  }
}

/** Percentage ceiling + dynamic max cap boundaries. */
function capBoundaryRows(rows: Row[]): void {
  const equities = [0, 60.39, 127, 1_000, 20_000, 1_000_000];
  const maxPcts = [0, 0.05, 0.1, 0.4, 1];
  const staticMaxes = [25, 500, 10_000, 1_000_000];
  for (const equity of equities) {
    for (const pct of maxPcts) {
      const equityMicro = microUsd(equity);
      const maxPctPpm = ppm(pct);
      const productMicro = Math.round((equityMicro * maxPctPpm) / 1_000_000);
      for (const staticMax of staticMaxes) {
        const cap = Math.min(microUsd(staticMax), productMicro);
        for (const [label, sizeMicro] of [
          ["below-1micro", Math.max(0, cap - 1)],
          ["at", cap],
          ["above-1micro", cap + 1],
        ] as const) {
          addRow(
            rows,
            `cap-${equity}-${pct}-${staticMax}-${label}`,
            overrides({
              equityMicro,
              maxPctPpm,
              staticMaxMicro: microUsd(staticMax),
              sizeMicro,
            }),
          );
        }
      }
    }
  }
}

/** Lane maxima: min(static lane cap, equity × pct) over the lane knobs. */
function laneCapRows(rows: Row[]): void {
  const equities = [0, 1_000, 50_000, 1_000_000];
  const laneStatics = [0, 25, 100, 5_000];
  const lanePcts = [0, 0.02, 0.1, 0.5];
  for (const equity of equities) {
    for (const laneStatic of laneStatics) {
      for (const lanePct of lanePcts) {
        addRow(
          rows,
          `lane-${equity}-${laneStatic}-${lanePct}`,
          overrides({
            equityMicro: microUsd(equity),
            laneStaticMicro: microUsd(laneStatic),
            lanePctPpm: ppm(lanePct),
          }),
        );
      }
    }
  }
}

/** Seeded random grid across the plausible operating range. */
function seededRows(rows: Row[]): void {
  const rand = seeded(0xf10);
  const pick = <T>(values: ReadonlyArray<T>): T => values[Math.floor(rand() * values.length)]!;
  const pcts = [0, 0.0001, 0.003333, 0.05, 0.07, 0.1, 0.25, 0.4, 0.5, 1];
  for (let i = 0; i < 160; i += 1) {
    const equity = 10 ** (rand() * 6);
    const equityMicro = microUsd(equity);
    const scale = Math.max(1, Math.round(equityMicro / 1_000));
    addRow(
      rows,
      `seeded-${i}`,
      overrides({
        equityMicro,
        sizeMicro: Math.round(rand() * scale * 2),
        floorMicro: microUsd(pick([0, 1, 10, 25, 100, 10_000])),
        staticMinMicro: microUsd(pick([0, 10, 25, 100])),
        staticMaxMicro: microUsd(pick([25, 500, 10_000, 1_000_000])),
        laneStaticMicro: microUsd(pick([0, 25, 100, 5_000])),
        minPctPpm: ppm(pick(pcts)),
        maxPctPpm: ppm(pick(pcts)),
        lanePctPpm: ppm(pick(pcts)),
      }),
    );
  }
}

/** Off-ppm-grid config percentage: the kernel rounds the factor to the
 *  nearest ppm while the TS oracle cross-multiplies its exact decimal. */
function offGridPctRows(rows: Row[]): void {
  const equityMicro = microUsd(500);
  const exactPpm = ppm(0.0040009);
  const productMicro = Math.round((equityMicro * exactPpm) / 1_000_000);
  for (const [label, sizeMicro] of [
    ["below-1micro", productMicro - 1],
    ["at", productMicro],
    ["above-1micro", productMicro + 1],
  ] as const) {
    addRow(
      rows,
      `off-grid-pct-${label}`,
      overrides({
        floorMicro: 0,
        staticMinMicro: 0,
        minPctPpm: exactPpm,
        maxPctPpm: 0,
        equityMicro,
        sizeMicro,
      }),
    );
  }
}

const rows: Row[] = [];
fixedFloorBoundaryRows(rows);
pctFloorBoundaryRows(rows);
effectiveMinTicketRows(rows);
capBoundaryRows(rows);
laneCapRows(rows);
seededRows(rows);
offGridPctRows(rows);

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
process.stdout.write(`ticket-sizing fixture: ${rows.length} rows\n`);
