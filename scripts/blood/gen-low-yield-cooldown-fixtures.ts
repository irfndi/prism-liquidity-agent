// Generates the Blood parity fixture table for the low-yield fee-density cooldown
// kernel (`native/blood/low_yield_kernels.blood`).
//
// Oracle: `engine/cooldown.ts` — `computeCooldownForExit` low-yield branch (integer
// ppm density + BigInt cross-multiplication since F9). The fixture stores the
// kernel-domain inputs (ppm density, ppm band, integer ms durations) and the
// production verdict for each case.
//
// Regenerate with: bun run scripts/blood/gen-low-yield-cooldown-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { computeCooldownForExit, type ExitCooldownConfig } from "../../engine/cooldown.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/low-yield-cooldown-cases.json",
);

interface CaseSpec {
  readonly name: string;
  readonly enabled: boolean;
  readonly densityKnown: boolean;
  readonly densityPpm: number;
  readonly oorMs: number;
  readonly minMs: number;
  readonly highPpm: number;
  readonly lowPpm: number;
}

const DEFAULT_OOR_MS = 14_400_000;
const DEFAULT_MIN_MS = 3_600_000;
const DEFAULT_HIGH_PPM = 5_000;
const DEFAULT_LOW_PPM = 500;

const caseOf = (name: string, patch: Partial<CaseSpec>): CaseSpec => ({
  name,
  enabled: true,
  densityKnown: true,
  densityPpm: 2_750,
  oorMs: DEFAULT_OOR_MS,
  minMs: DEFAULT_MIN_MS,
  highPpm: DEFAULT_HIGH_PPM,
  lowPpm: DEFAULT_LOW_PPM,
  ...patch,
});

function configOf(c: CaseSpec): ExitCooldownConfig {
  return {
    oorCooldownMs: c.oorMs,
    repeatOorCooldownMs: c.oorMs * 2,
    maxOorCooldownExits: 3,
    feeDensityCooldowns: c.enabled,
    feeDensityCooldownMinMs: c.minMs,
    feeDensityHighPct: c.highPpm / 1_000_000,
    feeDensityLowPct: c.lowPpm / 1_000_000,
  };
}

function expectedOf(c: CaseSpec): number {
  return computeCooldownForExit({
    trigger: "low-yield",
    consecutiveOorExits: 0,
    config: configOf(c),
    feeDensityPpmPerDay: c.densityKnown ? c.densityPpm : null,
  });
}

function cases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  // Lean concrete laws from Laws.lean.
  out.push(caseOf("lean-midpoint", { densityPpm: 2_750 }));
  out.push(caseOf("lean-quarter", { densityPpm: 1_625 }));

  // Static fallbacks: disabled, unknown density, inverted/collapsed bands,
  // floor not strictly below static, zero static duration.
  out.push(caseOf("disabled-high-density", { enabled: false, densityPpm: 9_000 }));
  out.push(caseOf("disabled-unknown", { enabled: false, densityKnown: false }));
  out.push(caseOf("unknown-density", { densityKnown: false }));
  out.push(caseOf("band-collapsed", { highPpm: 5_000, lowPpm: 5_000, densityPpm: 5_000 }));
  out.push(caseOf("band-inverted", { highPpm: 500, lowPpm: 5_000, densityPpm: 2_750 }));
  out.push(caseOf("floor-equals-static", { minMs: DEFAULT_OOR_MS, densityPpm: 5_000 }));
  out.push(caseOf("floor-above-static", { minMs: DEFAULT_OOR_MS * 2, densityPpm: 2_750 }));
  out.push(
    caseOf("zero-static-duration", {
      oorMs: 0,
      minMs: 0,
      densityPpm: 2_750,
    }),
  );

  // Clamp edges: ±1 ppm around both thresholds, the thresholds themselves,
  // zero density, and far above the band.
  const densityPoints = [
    0,
    1,
    DEFAULT_LOW_PPM - 1,
    DEFAULT_LOW_PPM,
    DEFAULT_LOW_PPM + 1,
    DEFAULT_HIGH_PPM - 1,
    DEFAULT_HIGH_PPM,
    DEFAULT_HIGH_PPM + 1,
    20_000,
  ];
  for (const densityPpm of densityPoints) {
    out.push(caseOf(`edge-density-${densityPpm}`, { densityPpm }));
  }

  // Non-divisible duration spans exercise the floor of the reduction.
  const spans: ReadonlyArray<readonly [number, number]> = [
    [3_600_007, 1_234_567],
    [14_400_001, 3_600_003],
    [999_983, 123_457],
    [86_400_000, 1],
  ];
  for (const [oorMs, minMs] of spans) {
    for (const densityPpm of [501, 1_234, 2_750, 4_999]) {
      out.push(
        caseOf(`span-${oorMs}-${minMs}-density-${densityPpm}`, { oorMs, minMs, densityPpm }),
      );
    }
  }

  // Other bands (including a narrow band and a wide band).
  const bands: ReadonlyArray<readonly [number, number]> = [
    [1_000, 500],
    [50_000, 1_000],
    [2_000, 10],
  ];
  for (const [highPpm, lowPpm] of bands) {
    for (const densityPpm of [
      lowPpm,
      lowPpm + 1,
      Math.floor((lowPpm + highPpm) / 2),
      highPpm - 1,
      highPpm,
    ]) {
      out.push(
        caseOf(`band-${highPpm}-${lowPpm}-density-${densityPpm}`, {
          highPpm,
          lowPpm,
          densityPpm,
        }),
      );
    }
  }

  // Seeded random sweep across bands, spans and densities inside/outside the band.
  let state = 0x5eed_1234;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let i = 0; i < 480; i++) {
    const lowPpm = 1 + Math.floor(next() * 5_000);
    const highPpm = lowPpm + 1 + Math.floor(next() * 20_000);
    const oorMs = 1_000 + Math.floor(next() * 40_000_000);
    const minMs = Math.floor(next() * oorMs);
    const densityPpm = Math.floor(next() * (highPpm + 5_000));
    out.push(
      caseOf(`random-${i}`, {
        enabled: next() > 0.1,
        densityKnown: next() > 0.1,
        densityPpm,
        oorMs,
        minMs,
        highPpm,
        lowPpm,
      }),
    );
  }
  return out;
}

export function buildFixture() {
  return cases().map((c) => ({
    name: c.name,
    enabled: c.enabled,
    density_known: c.densityKnown,
    density_ppm: c.densityPpm,
    oor_ms: c.oorMs,
    min_ms: c.minMs,
    high_ppm: c.highPpm,
    low_ppm: c.lowPpm,
    expectedMs: expectedOf(c),
  }));
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
